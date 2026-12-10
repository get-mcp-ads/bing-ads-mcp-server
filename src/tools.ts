/**
 * bing-ads-mcp-server: an open-source MCP server for Microsoft Advertising (Bing Ads API).
 * Copyright 2026 GetMCPAds. https://www.getmcpads.com
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { BingApiError, BingClient, bingErrorDetails, bingErrorLabel, bingId, type BingErrorDetail, type BingRow, type BingScope } from "./client.js";
import { isBingId, type BingConfig } from "./config.js";
import { bingAdCreatives } from "./creatives.js";
import { setupGuide } from "./guide.js";
import { redactSecretFields, redactText } from "./http.js";
import { searchLocations, type LocationQuery } from "./locations.js";
import { BING_OPERATIONS, type BingOperation } from "./operations.js";
import { PARAMETER_DESCRIPTIONS as D } from "./parameter-descriptions.js";
import { BING_REPORT_TIMEZONES, pollBingReport, reportReceipt, verifyReportReceipt } from "./reporting.js";
import { isPublicHttpsUrl } from "./safety.js";
import reportColumns from "./report-columns.json";
import schema from "./schema.json";

type Shape = Record<string, z.ZodTypeAny>;
export type Collector = {
  tool(name: string, description: string, shape: Shape, handler: (args: BingRow) => Promise<unknown>): void;
  resource?(name: string, uri: string, read: () => Promise<unknown>): void;
};

const id = (description: string) => z.string().refine(isBingId, "Use a numeric Microsoft Advertising ID.").describe(description);
const ids = (description: string, max = 100) => z.array(id("Numeric Microsoft Advertising ID.")).min(1).max(max).describe(description);
const accountId = id(D.accountId!);
const campaignType = z.enum(["Search", "Shopping", "Audience", "PerformanceMax", "Hotel", "App"]).describe(D.campaignType!);
const account = { accountId };
const campaign = { ...account, campaignId: id(D.campaignId!), campaignType };
const group = { ...campaign, adGroupId: id(D.adGroupId!) };
/** A campaign, or one of its ad groups when adGroupId is given. */
const parent = { ...campaign, adGroupId: id("Optional ad group ID in the selected campaign. Omit it to target the campaign itself.").optional() };
const entityOf = (a: BingRow) => a.adGroupId
  ? { level: "group" as const, EntityType: "AdGroup", EntityId: String(a.adGroupId) }
  : { level: "campaign" as const, EntityType: "Campaign", EntityId: String(a.campaignId) };
const EXTENSION_TYPES = ["SitelinkAdExtension", "CalloutAdExtension", "StructuredSnippetAdExtension", "ImageAdExtension", "CallAdExtension", "PriceAdExtension", "PromotionAdExtension", "LogoAdExtension", "ActionAdExtension", "LocationAdExtension", "FilterLinkAdExtension", "FlyerAdExtension", "VideoAdExtension", "DisclaimerAdExtension", "ReviewAdExtension", "AppAdExtension"] as const;
/** Criterion type names that Microsoft spells differently as an AudienceType. */
const AUDIENCE_TYPES: Record<string, string> = { CustomAudience: "Custom", InMarketAudience: "InMarket", ProductAudience: "Product" };
const native = z.record(z.string(), z.unknown()).describe(D.data!);
const confirm = z.boolean().prefault(false).describe(D.confirm!);
const REPORT_TYPES = Object.keys(reportColumns.reports) as [keyof typeof reportColumns.reports, ...(keyof typeof reportColumns.reports)[]];
const ENTITIES = Object.keys(schema.entities) as [keyof typeof schema.entities, ...(keyof typeof schema.entities)[]];

const PREVIEW_MESSAGE = "Preview only, nothing was sent. Ask the user to approve this exact change, then repeat the same call with confirm: true.";

/** Shared rename preview: nothing is sent, the confirmed call applies this exact change. */
export function renamePreview(action: string, target: string, newName: string, details: Record<string, unknown> = {}) {
  return { applied: false, action, change: { target, newName, ...details }, message: PREVIEW_MESSAGE };
}

/** Microsoft refused every entity of a write: nothing was created or changed. */
class BingRejection extends Error {
  constructor(readonly details: BingErrorDetail[]) {
    super(`Microsoft Advertising refused this request${details.length ? ` (${details.map(bingErrorLabel).join(", ")})` : ""}. Nothing was created or changed; correct it before trying again.`);
  }
}

/** Microsoft applied only part of a multi-item write; its answer is kept. */
class BingPartialWrite extends Error {
  constructor(readonly result: BingRow, readonly details: BingErrorDetail[], created: number, sent: number) {
    super(`Microsoft Advertising applied part of this request (${created} of ${sent}): ${details.map(bingErrorLabel).join(", ")}.`);
  }
}

/** IDs a write returned: XxxIds lists, IdCollections ({ Ids }) and identities ({ Id }). */
function returnedIds(r: BingRow): unknown[] | null {
  const lists = Object.entries(r).filter(([k, v]) => /(Ids|Identities)$/.test(k) && Array.isArray(v)).map(([, v]) => v as unknown[]);
  if (!lists.length) return null;
  return lists.flat().flatMap(v => v && typeof v === "object" ? Array.isArray((v as BingRow).Ids) ? (v as BingRow).Ids as unknown[] : [(v as BingRow).Id ?? null] : [v]);
}

/**
 * Microsoft reports refused entities in an HTTP 200 answer, as PartialErrors
 * with a null ID. With errors and no returned ID, nothing was created or
 * changed. With every ID returned, the errors are warnings. A mix is a partial
 * write that must never be replayed.
 */
export function settleBingWrite(r: BingRow): BingRow {
  const errors = [r.PartialErrors, r.NestedPartialErrors].flatMap(v => Array.isArray(v) ? v : []);
  if (!errors.length) return r;
  const details = bingErrorDetails(errors), returned = returnedIds(r);
  if (returned?.length && returned.every(v => v != null)) return { ...r, warnings: details };
  if (!returned || returned.every(v => v == null)) throw new BingRejection(details);
  throw new BingPartialWrite(r, details, returned.filter(v => v != null).length, returned.length);
}

function setup(collector: Collector, config: BingConfig, api: BingClient, writes = false) {
  const allowed = config.allowedAccounts;
  const output = (data: unknown, error = false) => ({
    ...(error ? { isError: true } : {}),
    content: [{ type: "text" as const, text: redactText(JSON.stringify(redactSecretFields(data), null, 2), api.secrets()) }],
  });
  /** The allowlist check that runs before every account-bound request. */
  const scope = (a: BingRow): BingScope => {
    const selected = bingId(a.accountId);
    if (!Object.hasOwn(allowed, selected)) throw new Error("Microsoft Advertising account is not in BING_ADS_ACCOUNT_IDS.");
    return { accountId: selected, customerId: bingId(allowed[selected]) };
  };
  const call = async (a: BingRow, op: BingOperation, body: BingRow) => {
    const result = await api.request(op, body, scope(a));
    return BING_OPERATIONS[op].write ? settleBingWrite(result) : result;
  };
  const list = (r: BingRow, field: string): BingRow[] => {
    if (!Array.isArray(r[field])) throw new Error("Microsoft Advertising returned an incomplete entity list.");
    return (r[field] as unknown[]).filter(v => v && typeof v === "object") as BingRow[];
  };
  /** Verifies the account, then the campaign and ad group, against Microsoft before use. */
  const own = async (a: BingRow, level: "account" | "campaign" | "group" = "account") => {
    const selected = scope(a);
    const r = (await call(a, "getaccount", { AccountId: selected.accountId })).Account as BingRow | undefined;
    if (!r || bingId(r.Id) !== selected.accountId || bingId(r.ParentCustomerId) !== selected.customerId) {
      throw new Error("Microsoft Advertising account/customer scope mismatch. Check the customer ID configured for this account.");
    }
    if (level === "account") return r;
    const campaigns = list(await call(a, "getcampaignsbyids", { AccountId: selected.accountId, CampaignIds: [a.campaignId], CampaignType: a.campaignType }), "Campaigns");
    if (!campaigns.some(c => String(c.Id) === a.campaignId)) throw new Error("Microsoft Advertising campaign is not in the selected account and type.");
    if (level === "group") {
      const groups = list(await call(a, "getadgroupsbyids", { CampaignId: a.campaignId, AdGroupIds: [a.adGroupId] }), "AdGroups");
      if (!groups.some(g => String(g.Id) === a.adGroupId)) throw new Error("Microsoft Advertising ad group is not in the selected campaign.");
    }
    return r;
  };
  const add = (name: string, description: string, shape: Shape, fn: (a: BingRow) => Promise<unknown>) => collector.tool(`bing_${name}`, description, shape, async raw => {
    try { return output(await fn(z.object(shape).strict().parse(raw ?? {}))); }
    catch (e) {
      // A 4xx answer, or a refusal of every entity, is conclusive: nothing changed.
      if (writes && (e instanceof BingRejection || (e instanceof BingApiError && e.refused))) {
        const details = e.details;
        const listed = details.length ? `: ${details.map(bingErrorLabel).join(", ")}` : e instanceof BingApiError && e.codes.length ? `: ${e.codes.join(", ")}` : "";
        return output({
          error: e instanceof BingApiError ? `Microsoft Advertising refused this request (HTTP ${e.status}${listed}). Nothing was created or changed; ${e.status === 429 ? "wait before trying again" : "correct it before trying again"}.` : e.message,
          applied: false, outcome: "rejected", errors: details,
        }, true);
      }
      if (e instanceof BingPartialWrite) {
        return output({ error: e.message, applied: "partial", errors: e.details, result: e.result, reconcile: "Some items were refused and the others were applied. Read back before resending only the refused items; never replay the whole request." }, true);
      }
      const message = e instanceof z.ZodError ? `Invalid arguments: ${e.issues.map(i => `${i.path.join(".") || "input"} ${i.message}`).join("; ")}` : e instanceof Error ? e.message : "Microsoft Advertising request failed.";
      return output({ error: message, retry: Object.hasOwn(shape, "confirm") ? "Reconcile an uncertain write before retrying. A local preview is not provider acceptance." : "Fix the request or wait before retrying." }, true);
    }
  });
  return { scope, call, list, own, add, output };
}

/** Confirmed write result. Refusals and partial writes were already raised by settleBingWrite. */
function applied(operation: string, response: BingRow) {
  const { warnings, ...rest } = response;
  return { applied: true, operation, response: rest, ...(Array.isArray(warnings) && warnings.length ? { warnings } : {}) };
}

export function registerBingReads(collector: Collector, config: BingConfig, api: BingClient) {
  const { scope, call, own, add } = setup(collector, config, api);
  const allowed = config.allowedAccounts;

  add("list_accounts", "List the accounts in BING_ADS_ACCOUNT_IDS that this user can reach, with name, number, currency, status and owning customer. Discovery pages through every account Microsoft returns, then keeps only the configured ones.", {}, async () => {
    const found = (await api.accounts()).filter(a => Object.hasOwn(allowed, a.id));
    return {
      accounts: found.map(a => ({ ...a, configuredCustomerId: allowed[a.id], customerMatches: allowed[a.id] === a.customerId })),
      missing: Object.keys(allowed).filter(accountId => !found.some(a => a.id === accountId)),
      selectedAccountsOnly: true,
    };
  });
  add("health_check", "Read the selected account and confirm the environment, owning customer and currency. This does not validate every feature.", account, async a => {
    const accountRecord = await own(a);
    return { environment: config.environment, identityProvider: config.identityProvider, writesEnabled: config.enableWrites, scope: scope(a), Account: accountRecord };
  });
  add("get_campaigns", "Read native campaign configuration, budget, settings and status for one campaign type. Repeat for other types to inventory the whole account.", { ...account, campaignType: campaignType.describe("Campaign type to read. Call once per type for a full inventory.") }, async a => {
    await own(a); return call(a, "getcampaignsbyaccountid", { AccountId: a.accountId, CampaignType: a.campaignType });
  });
  add("get_ad_groups", "Read ad groups and their native configuration in an owned campaign.", campaign, async a => {
    await own(a, "campaign"); return call(a, "getadgroupsbycampaignid", { CampaignId: a.campaignId });
  });
  add("get_ads", "Read ads with their native creative assets, URLs and status. adTypes controls which formats Microsoft returns.", {
    ...group, adTypes: z.array(z.enum(["ResponsiveSearch", "ResponsiveAd", "DynamicSearch", "Product", "AppInstall", "ExpandedText", "Text"])).min(1).max(7).describe("Ad formats to return. Microsoft omits formats that are not listed."),
  }, async a => {
    await own(a, "group"); return call(a, "getadsbyadgroupid", { AdGroupId: a.adGroupId, AdTypes: a.adTypes });
  });
  add("get_keywords", "Read keywords, match types, bids and status from an owned ad group.", group, async a => {
    await own(a, "group"); return call(a, "getkeywordsbyadgroupid", { AdGroupId: a.adGroupId });
  });
  add("get_targeting", "Read configured campaign or ad group targeting for one criterion type, inclusions and exclusions included. This is configuration, not demographic performance.", {
    ...campaign,
    adGroupId: id("Optional ad group ID. Omit it to read campaign-level criteria.").optional(),
    criterionType: z.enum(["Age", "Gender", "DayTime", "Device", "Location", "LocationIntent", "Radius", "RemarketingList", "CustomAudience", "InMarketAudience", "ProductAudience", "CombinedList", "CustomerList", "SimilarRemarketingList", "ImpressionBasedRemarketingList", "Webpage", "ProductPartition", "Genre"]).describe("Criterion type to read. Call once per type."),
  }, async a => {
    await own(a, a.adGroupId ? "group" : "campaign");
    return a.adGroupId
      ? call(a, "getadgroupcriterionsbyids", { AdGroupId: a.adGroupId, AdGroupCriterionIds: null, CriterionType: a.criterionType })
      : call(a, "getcampaigncriterionsbyids", { CampaignId: a.campaignId, CampaignCriterionIds: null, CriterionType: a.criterionType });
  });
  add("get_audiences", "Read audience configuration for one audience type. An empty audience does not establish that it can be matched or targeted.", {
    ...account,
    type: z.enum(["RemarketingList", "CustomAudience", "InMarketAudience", "ProductAudience", "CombinedList", "CustomerList", "ImpressionBasedRemarketingList", "CustomSegment"]).describe("Audience type to read."),
    audienceIds: ids("Optional audience IDs. Omit to read every audience of this type.").optional(),
  }, async a => {
    await own(a); return call(a, "getaudiencesbyids", { AudienceIds: a.audienceIds ?? null, Type: AUDIENCE_TYPES[String(a.type)] ?? a.type });
  });
  add("get_uet_tags", "Read UET tracking tag configuration. Nothing is installed on a website.", { ...account, tagIds: ids("Optional UET tag IDs. Omit to read every tag.").optional() }, async a => {
    await own(a); return call(a, "getuettagsbyids", { TagIds: a.tagIds ?? null });
  });
  add("get_conversion_goals", "Read conversion goal configuration. This does not establish that conversions are being recorded.", {
    ...account,
    goalIds: ids("Optional conversion goal IDs. Omit to read every goal of this type.").optional(),
    type: z.enum(["Url", "Event", "Duration", "PagesViewedPerVisit", "OfflineConversion", "AppInstall"]).describe("Conversion goal type to read."),
  }, async a => {
    await own(a); return call(a, "getconversiongoalsbyids", { ConversionGoalIds: a.goalIds ?? null, ConversionGoalTypes: a.type });
  });
  add("get_media", "Read metadata of uploaded media by ID in the selected account, including image representations and their URLs.", { ...account, mediaIds: ids("Media IDs to read, up to 100.") }, async a => {
    await own(a); return call(a, "getmediametadatabyids", { MediaIds: a.mediaIds });
  });
  add("get_videos", "Read account video assets and processing status. Active means the media is ready, not that an ad is delivering.", {
    ...account,
    videoIds: ids("Optional video IDs. Omit to page through every video.").optional(),
    page: z.number().int().min(0).prefault(0).describe("Zero-based page index."),
    pageSize: z.number().int().min(1).max(100).prefault(50).describe("Videos per page, 1 to 100."),
  }, async a => {
    await own(a); return call(a, "getvideosbyids", { VideoIds: a.videoIds ?? null, PageInfo: { Index: a.page, Size: a.pageSize } });
  });
  add("get_asset_groups", "Read Performance Max asset groups with their native creative configuration and status.", { ...account, campaignId: id("Numeric Performance Max campaign ID in the selected account.") }, async a => {
    a.campaignType = "PerformanceMax"; await own(a, "campaign"); return call(a, "getassetgroupsbycampaignid", { CampaignId: a.campaignId });
  });
  add("get_negative_keywords", "Read the negative keywords of an owned campaign, or of one of its ad groups.", parent, async a => {
    const target = entityOf(a); await own(a, target.level);
    return call(a, "getnegativekeywordsbyentityids", { EntityIds: [target.EntityId], EntityType: target.EntityType, ...(a.adGroupId ? { ParentEntityId: a.campaignId } : {}) });
  });
  add("get_ad_extensions", "Read the ad extensions (assets) attached to an owned campaign or ad group, with their native content.", {
    ...parent, types: z.array(z.enum(EXTENSION_TYPES)).min(1).max(EXTENSION_TYPES.length).prefault([...EXTENSION_TYPES]).describe("Extension types to read. Omit to read every type."),
  }, async a => {
    const target = entityOf(a); await own(a, target.level);
    return call(a, "getadextensionsassociations", { AccountId: a.accountId, AdExtensionType: (a.types as string[]).join(", "), AssociationType: target.EntityType, EntityIds: [target.EntityId] });
  });
  add("get_geo_file", "Get Microsoft's current geographic targeting file link. Use its Location IDs; never reuse Google location IDs. The link is returned as data and not downloaded. To look up IDs by name, use bing_search_locations.", account, async a => {
    await own(a); return call(a, "getgeolocationsfileurl", { Version: "2.0", LanguageLocale: "en", CompressionType: "GZip" });
  });
  const iso2 = z.string().regex(/^[A-Z]{2}$/).describe("ISO 3166-1 alpha-2 country code, for example FR.");
  add("search_locations", "Find Microsoft location IDs (LocationCriterion) in Microsoft's current geographic targeting file: countries by ISO code, and regions or states, cities and postal codes by their English name within one country. Returns the Active candidates with their display names; a name with several candidates is ambiguous. Write \"Springfield, Missouri\" to name a city with its region. Downloads and streams Microsoft's file once per call. Read-only.", {
    ...account,
    countries: z.array(iso2).max(60).prefault([]).describe("Country codes to resolve to Microsoft country location IDs."),
    places: z.array(z.object({
      kind: z.enum(["region", "city", "postal_code"]).describe("Kind of place."),
      name: z.string().trim().min(1).max(100).describe("English name, or postal code. For a city, add its region after a comma to narrow it."),
      countryCode: iso2,
    }).strict()).max(6000).prefault([]).describe("Regions, cities and postal codes to resolve, each within its country."),
  }, async a => {
    if (!(a.countries as string[]).length && !(a.places as LocationQuery[]).length) throw new Error("Give at least one country or place to look up.");
    await own(a);
    const file = await call(a, "getgeolocationsfileurl", { Version: "2.0", LanguageLocale: "en", CompressionType: "GZip" });
    const found = await searchLocations(file.FileUrl, a.countries as string[], a.places as LocationQuery[]);
    return { dataKind: "microsoft_locations", fileLastModified: file.LastModifiedTimeUtc ?? null, ...found, readOnly: true, limitations: ["Names are matched against Microsoft's English display names, ignoring accents and punctuation.", "At most 20 candidates are returned per query."] };
  });
  add("list_ad_creatives", "List image assets linked to account-owned ads and Performance Max asset groups, with parent IDs and names. Bounded scan; no inferred delivery, video contents or KPI attribution.", {
    ...account,
    campaignIds: ids("Optional campaign IDs to scan, up to 20.", 20).optional(),
    limit: z.number().int().min(1).max(60).prefault(24).describe("Maximum image assets to return."),
    maxCampaigns: z.number().int().min(1).max(20).prefault(10).describe("Maximum campaigns to scan."),
    maxGroups: z.number().int().min(1).max(30).prefault(15).describe("Maximum ad groups to scan across those campaigns."),
  }, async a => {
    await own(a);
    return bingAdCreatives((op, body) => call(a, op, body), String(a.accountId), { limit: Number(a.limit), maxCampaigns: Number(a.maxCampaigns), maxGroups: Number(a.maxGroups), campaignIds: a.campaignIds as string[] | undefined });
  });
  add("get_reporting_schema", "Read the pinned report types and the native columns each one supports, with official references. A column in this list is not evidence of populated data.", {}, async () => reportColumns);
  add("get_write_schema", "Read the pinned native fields of a Microsoft Advertising entity. Read each polymorphic object's documentation for its REST Type value. Account eligibility is separate.", {
    entity: z.enum(ENTITIES).describe("Entity whose native fields to read."),
  }, async a => ({ checkedAt: schema.checkedAt, ...schema.entities[a.entity as keyof typeof schema.entities] }));
  add("get_setup_guide", "Coverage, safety rules and known limitations of this server. Read it before claiming that a feature is or is not supported.", {}, async () => setupGuide(config));
  add("get_insights", "Submit an asynchronous Microsoft Advertising report for the selected account and return a receipt. Poll the receipt with bing_get_report. Column compatibility and sandbox data availability apply.", {
    ...account,
    reportType: z.enum(REPORT_TYPES).describe("Native report type. Each type supports its own columns; see bing_get_reporting_schema."),
    aggregation: z.enum(["Daily", "Summary"]).prefault("Daily").describe("Daily returns one row per day. Summary returns period totals; omit TimePeriod from columns to avoid splitting rows."),
    reportTimeZone: z.enum(Object.keys(BING_REPORT_TIMEZONES) as [string, ...string[]]).optional().describe("Native Microsoft reporting time zone. Omit it to keep Microsoft's default."),
    returnOnlyCompleteData: z.boolean().prefault(false).describe("True makes Microsoft return an error instead of a report while data for the requested period is still being processed."),
    campaignId: id("Optional campaign ID to scope the report. Not supported by account reports.").optional(),
    since: z.string().date().describe("First day of the report, YYYY-MM-DD, inclusive."),
    until: z.string().date().describe("Last day of the report, YYYY-MM-DD, inclusive, on or after since."),
    columns: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,79}$/)).min(1).max(50).describe("Native report columns compatible with reportType; see bing_get_reporting_schema."),
  }, async a => {
    if (String(a.until) < String(a.since)) throw new Error("Microsoft Advertising report date range is reversed.");
    const supported: string[] = reportColumns.reports[a.reportType as keyof typeof reportColumns.reports].columns;
    const unsupported = (a.columns as string[]).filter(column => !supported.includes(column));
    if (unsupported.length) throw new Error(`Microsoft Advertising columns are incompatible with this report type: ${unsupported.slice(0, 10).join(", ")}.`);
    if (a.campaignId && a.reportType === "AccountPerformanceReportRequest") throw new Error("Account reports do not support campaign scope.");
    await own(a);
    const date = (s: unknown) => { const [Year, Month, Day] = String(s).split("-").map(Number); return { Year, Month, Day }; };
    const r = await call(a, "submitgeneratereport", { ReportRequest: {
      Type: a.reportType, ReportName: "bing-ads-mcp", Format: "Csv", FormatVersion: "2.0", Aggregation: a.aggregation,
      ExcludeReportHeader: true, ExcludeReportFooter: true, ReturnOnlyCompleteData: a.returnOnlyCompleteData,
      // Product dimension reports reject AccountId and identify the account by AccountNumber.
      Columns: [...new Set([...(a.reportType === "ProductDimensionPerformanceReportRequest" ? ["AccountNumber"] : ["AccountId"]), ...(a.columns as string[])])],
      Scope: a.campaignId ? { Campaigns: [{ AccountId: a.accountId, CampaignId: a.campaignId }] } : { AccountIds: [a.accountId] },
      Time: { ...(a.reportTimeZone ? { ReportTimeZone: a.reportTimeZone } : {}), CustomDateRangeStart: date(a.since), CustomDateRangeEnd: date(a.until) },
    } });
    if (typeof r.ReportRequestId !== "string" || !r.ReportRequestId) throw new Error("Microsoft Advertising report request ID missing.");
    return { status: "Submitted", receipt: reportReceipt(config, String(a.accountId), r.ReportRequestId), next: "bing_get_report", dataValidation: "Report acceptance does not establish that rows or metrics are populated." };
  });
  add("get_report", "Poll and download a report submitted by bing_get_insights for the same account. Returns up to 2,000 CSV rows as strings; narrow the range when truncated is true. Empty sandbox output is not production evidence.", {
    ...account, receipt: z.string().max(3000).describe("Receipt returned by bing_get_insights in this server session. It expires after one hour."),
  }, async a => {
    const job = verifyReportReceipt(String(a.receipt), config, String(a.accountId));
    await own(a); return pollBingReport(api, job, scope(a));
  });

  collector.resource?.("Microsoft Advertising guide", "bing-ads://guide", async () => ({
    contents: [{ uri: "bing-ads://guide", mimeType: "application/json", text: JSON.stringify(setupGuide(config), null, 2) }],
  }));
}

function payload(raw: unknown, a: BingRow, create: boolean, paused: boolean): BingRow {
  const data = { ...(raw as BingRow) };
  for (const field of ["AccountId", "ParentId"]) if (data[field] != null && String(data[field]) !== a.accountId) throw new Error("Microsoft Advertising payload account mismatch.");
  if (create && data.Id != null) throw new Error("New Microsoft Advertising entities must not specify an Id.");
  if (data.CustomerShare != null || data.CustomerId != null) throw new Error("Cross-customer sharing is not exposed by this server.");
  if (paused) {
    if (data.Status != null && !["Paused", ...(create ? [] : ["Active"])].includes(String(data.Status))) throw new Error("Create advertising entities Paused; updates allow only Paused or Active.");
    if (create) data.Status = "Paused";
  }
  return data;
}

function preview(config: BingConfig, operation: string, body: BingRow, data?: BingRow) {
  return {
    applied: false, preview: true, environment: config.environment, operation, body, providerValidation: false,
    ownership: "Checked against Microsoft on the confirmed call.",
    activationMaySpend: data?.Status === "Active",
    message: PREVIEW_MESSAGE,
  };
}

/**
 * Microsoft documents ImageMedia4x1 and ImageMedia1x2 but accepts only an
 * upper-case X (error 3883 otherwise), so either spelling is sent upper-case.
 */
function imageSubTypes(data: BingRow): BingRow {
  if (!Array.isArray(data.Images)) return data;
  return { ...data, Images: data.Images.map(link => {
    const asset = link && typeof link === "object" ? (link as BingRow).Asset as BingRow | undefined : undefined;
    const sub = typeof asset?.SubType === "string" ? asset.SubType.replace(/^ImageMedia(\d+)x(\d+)$/, "ImageMedia$1X$2") : undefined;
    return sub && sub !== asset!.SubType ? { ...(link as BingRow), Asset: { ...asset, SubType: sub } } : link;
  }) };
}

/** Customer list members: SHA-256 of the trimmed, lowercased email, as Microsoft requires. */
export function hashEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  const at = email.lastIndexOf("@");
  if (at < 1 || at === email.length - 1 || /\s/.test(email) || !email.slice(at + 1).includes(".")) throw new Error("An email is not a valid address. Nothing was uploaded.");
  return createHash("sha256").update(email).digest("hex");
}

export function registerBingWrites(collector: Collector, config: BingConfig, api: BingClient) {
  const { scope, call, own, list, add } = setup(collector, config, api, true);
  const specs = [
    ["campaign", "addcampaigns", "updatecampaigns", "Campaigns", account, "account"],
    ["ad_group", "addadgroups", "updateadgroups", "AdGroups", campaign, "campaign"],
    ["ad", "addads", "updateads", "Ads", group, "group"],
    ["keyword", "addkeywords", "updatekeywords", "Keywords", group, "group"],
    ["audience", "addaudiences", "updateaudiences", "Audiences", account, "account"],
  ] as const;
  const label = (kind: string) => kind.replace("_", " ");
  for (const [kind, createOp, updateOp, field, shape, level] of specs) for (const create of [true, false]) {
    const updateShape: Shape = create ? {} : { id: id(`Numeric ID of the ${label(kind)} to update.`), ...(kind === "campaign" ? { campaignType: campaignType.describe("Native type of the campaign being updated, used to verify ownership.") } : {}) };
    const created = kind === "audience" ? "" : kind === "campaign" ? " Campaigns are created Paused." : ` ${label(kind)[0]!.toUpperCase()}${label(kind).slice(1)}s are created Paused.`;
    add(`${create ? "create" : "update"}_${kind}`, `${create ? "Create" : "Update"} a Microsoft Advertising ${label(kind)} with native fields. Preview by default.${create ? created : " Setting Status to Active can start spending."} Read bing_get_write_schema and the current configuration first.`, { ...shape, ...updateShape, data: native, confirm }, async a => {
      scope(a);
      const data = kind === "ad" ? imageSubTypes(payload(a.data, a, create, true)) : payload(a.data, a, create, kind !== "audience");
      if (!create) { if (data.Id != null && String(data.Id) !== a.id) throw new Error("Microsoft Advertising update ID mismatch."); data.Id = a.id; }
      if (kind === "campaign" && create) campaignType.parse(data.CampaignType);
      if (kind === "audience") {
        if (data.Scope && data.Scope !== "Account") throw new Error("Audience sharing across accounts is not exposed.");
        if (create) { data.Scope = "Account"; data.ParentId = a.accountId; }
      }
      const body: BingRow = { [field]: [data], ...(kind === "campaign" ? { AccountId: a.accountId } : kind === "ad_group" ? { CampaignId: a.campaignId } : kind === "ad" || kind === "keyword" ? { AdGroupId: a.adGroupId } : {}) };
      const operation = create ? createOp : updateOp;
      if (!a.confirm) return preview(config, operation, body, data);
      await own(a, level);
      if (!create) {
        let current: BingRow[];
        if (kind === "campaign") { await own({ ...a, campaignId: a.id }, "campaign"); current = [{ Id: a.id }]; }
        else if (kind === "ad_group") current = list(await call(a, "getadgroupsbycampaignid", { CampaignId: a.campaignId }), "AdGroups");
        else if (kind === "ad") {
          if (typeof data.Type !== "string") throw new Error("Microsoft Advertising ad Type is required for an update.");
          current = list(await call(a, "getadsbyadgroupid", { AdGroupId: a.adGroupId, AdTypes: [data.Type] }), "Ads");
        } else if (kind === "keyword") current = list(await call(a, "getkeywordsbyadgroupid", { AdGroupId: a.adGroupId }), "Keywords");
        else {
          if (typeof data.Type !== "string") throw new Error("Microsoft Advertising audience Type is required for an update.");
          current = list(await call(a, "getaudiencesbyids", { AudienceIds: [a.id], Type: data.Type }), "Audiences");
        }
        if (!current.some(r => String(r.Id) === a.id)) throw new Error("Microsoft Advertising entity is not in the selected parent.");
        if (kind === "audience" && current.some(r => String(r.Id) === a.id && (r.Scope !== "Account" || String(r.ParentId) !== a.accountId))) {
          throw new Error("Updating shared audiences is not exposed; select an account-owned audience.");
        }
      }
      return applied(operation, await call(a, operation, body));
    });
  }

  // Campaigns and ad groups accept a partial update, so a rename sends Name
  // alone. Ads have no name. Accounts only accept a full update.
  const name = (max: number, min = 1) => z.string().trim().min(min).max(max).describe(`${D.name} ${min} to ${max} characters, unique among its siblings.`);
  add("rename_campaign", "Rename a Microsoft Advertising campaign. The name is the only thing that changes. Preview by default.", { ...campaign, name: name(128), confirm }, async a => {
    scope(a);
    if (!a.confirm) return renamePreview("bing_rename_campaign", String(a.campaignId), String(a.name), { environment: config.environment });
    await own(a, "campaign");
    return applied("updatecampaigns", await call(a, "updatecampaigns", { AccountId: a.accountId, Campaigns: [{ Id: a.campaignId, Name: a.name }] }));
  });
  const deletion = (operation: string, target: Record<string, unknown>) => ({
    ...preview(config, operation, {}), body: undefined, target, permanent: true,
    message: "Preview only, nothing was sent. Microsoft cannot restore a deleted entity; pausing is the reversible choice. Ask the user to approve this exact deletion, then repeat the same call with confirm: true.",
  });
  add("delete_campaign", "Delete one campaign of the selected account, with its ad groups, ads and keywords. Microsoft cannot restore it; setting Status to Paused with bing_update_campaign is the reversible choice. Ownership is read first and the campaign is read back after deletion. Preview by default.", { ...campaign, confirm }, async a => {
    scope(a);
    if (!a.confirm) return deletion("deletecampaigns", { campaignId: a.campaignId });
    await own(a, "campaign");
    const response = await call(a, "deletecampaigns", { AccountId: a.accountId, CampaignIds: [a.campaignId] });
    let after: BingRow | undefined, readFailed = false;
    try { after = list(await call(a, "getcampaignsbyids", { AccountId: a.accountId, CampaignIds: [a.campaignId], CampaignType: a.campaignType }), "Campaigns").find(c => String(c.Id) === a.campaignId); } catch { readFailed = true; }
    return { ...applied("deletecampaigns", response), deleted: { campaignId: a.campaignId }, verification: { confirmed: !readFailed && (!after || after.Status === "Deleted"), status: readFailed ? "read failed" : after?.Status ?? "not returned" } };
  });
  add("delete_ad_group", "Delete one ad group of the selected campaign, with its ads and keywords. Microsoft cannot restore it; setting Status to Paused with bing_update_ad_group is the reversible choice. Ownership is read first and the ad group is read back after deletion. Preview by default.", { ...group, confirm }, async a => {
    scope(a);
    if (!a.confirm) return deletion("deleteadgroups", { campaignId: a.campaignId, adGroupId: a.adGroupId });
    await own(a, "group");
    const response = await call(a, "deleteadgroups", { CampaignId: a.campaignId, AdGroupIds: [a.adGroupId] });
    let after: BingRow | undefined, readFailed = false;
    try { after = list(await call(a, "getadgroupsbyids", { CampaignId: a.campaignId, AdGroupIds: [a.adGroupId] }), "AdGroups").find(g => String(g.Id) === a.adGroupId); } catch { readFailed = true; }
    return { ...applied("deleteadgroups", response), deleted: { adGroupId: a.adGroupId }, verification: { confirmed: !readFailed && (!after || after.Status === "Deleted"), status: readFailed ? "read failed" : after?.Status ?? "not returned" } };
  });
  add("rename_ad_group", "Rename a Microsoft Advertising ad group. The name is the only thing that changes. Preview by default.", { ...group, name: name(256), confirm }, async a => {
    scope(a);
    if (!a.confirm) return renamePreview("bing_rename_ad_group", String(a.adGroupId), String(a.name), { environment: config.environment });
    await own(a, "group");
    return applied("updateadgroups", await call(a, "updateadgroups", { CampaignId: a.campaignId, AdGroups: [{ Id: a.adGroupId, Name: a.name }] }));
  });
  add("rename_account", "Rename the selected Microsoft Advertising account. Microsoft only accepts a full account update, so the account is read and written back unchanged except for its name. Preview by default.", { ...account, name: name(100, 3), confirm }, async a => {
    scope(a);
    if (!a.confirm) return renamePreview("bing_rename_account", String(a.accountId), String(a.name), { environment: config.environment });
    // The read carries LastModifiedTime, which Microsoft uses to refuse a stale overwrite.
    const current = await own(a);
    return applied("updateaccount", await call(a, "updateaccount", { Account: { ...current, Name: a.name } }));
  });
  add("import_video", "Import a video from your directly downloadable public HTTPS file into the selected account. Microsoft fetches and transcodes it asynchronously; a returned ID does not mean it is ready. Poll bing_get_videos. Does not create or activate an ad. Preview by default.", {
    ...account,
    sourceUrl: z.string().url().refine(isPublicHttpsUrl, "Use a public HTTPS video URL without credentials or a custom port.").describe("Public, directly downloadable HTTPS video file that you own. Microsoft fetches it; this server does not."),
    description: z.string().min(1).max(500).describe("Description that identifies this video asset in the account."),
    confirm,
  }, async a => {
    scope(a); const body = { Videos: [{ SourceUrl: a.sourceUrl, Description: a.description }] };
    if (!a.confirm) return preview(config, "addvideos", body);
    await own(a);
    const added = await call(a, "addvideos", body);
    const videoIds = (Array.isArray(added.VideoIds) ? added.VideoIds : []).filter((v: unknown) => v != null).map(String);
    if (!videoIds.length) return applied("addvideos", added);
    // Microsoft answers an import of a source URL it already has with the existing video's ID.
    let videos: BingRow[];
    try { videos = list(await call(a, "getvideosbyids", { VideoIds: videoIds }), "Videos"); } catch { return applied("addvideos", added); }
    const reused = videos.filter(v => v.Description !== a.description);
    if (!reused.length) return applied("addvideos", added);
    return { ...applied("addvideos", added), existing: true, reusedVideos: reused.map(v => ({ id: String(v.Id), description: v.Description ?? null })), message: "Microsoft already had a video from this source URL and returned its ID: no new video was created and the description given here was not applied. Use bing_update_video to change its description." };
  });
  add("update_video", "Update the description of an account-owned video asset. Does not change delivery or replace the video source. Preview by default; read back with bing_get_videos.", {
    ...account, videoId: id("Numeric ID of a video in the selected account."), description: z.string().min(1).max(500).describe("Replacement description for the video."), confirm,
  }, async a => {
    scope(a); const body = { Videos: [{ Id: a.videoId, Description: a.description }] };
    if (!a.confirm) return preview(config, "updatevideos", body);
    await own(a);
    const current = list(await call(a, "getvideosbyids", { VideoIds: [a.videoId] }), "Videos");
    if (!current.some(v => String(v.Id) === a.videoId)) throw new Error("Microsoft Advertising video is not in the selected account.");
    return applied("updatevideos", await call(a, "updatevideos", body));
  });
  add("upload_image", "Upload image bytes to the selected account's media library. Does not create or activate an ad. The preview reports the encoded length without repeating the image.", {
    ...account,
    base64: z.string().min(8).max(6_000_000).regex(/^[A-Za-z0-9+/]+={0,2}$/).describe("Base64 image bytes without a data URL prefix, up to 6 million encoded characters."),
    confirm,
  }, async a => {
    scope(a);
    if (!a.confirm) return { ...preview(config, "addmedia", {}), body: undefined, encodedLength: String(a.base64).length };
    await own(a); return applied("addmedia", await call(a, "addmedia", { AccountId: a.accountId, Media: [{ Type: "Image", MediaType: "GenericImage", Data: a.base64 }] }));
  });
  add("create_asset_group", "Create a Paused Performance Max asset group with text and image assets. Requires an eligible campaign and every required asset. A local preview is not provider validation.", {
    ...account, campaignId: id("Numeric Performance Max campaign ID in the selected account."), data: native, confirm,
  }, async a => {
    scope(a); const data = imageSubTypes(payload(a.data, a, true, true)); const body = { CampaignId: a.campaignId, AssetGroups: [data] };
    if (!a.confirm) return preview(config, "addassetgroups", body, data);
    await own({ ...a, campaignType: "PerformanceMax" }, "campaign"); return applied("addassetgroups", await call(a, "addassetgroups", body));
  });
  // MaxConversions bidding is refused (4733 ConversionGoalCriteriaNotMetForBiddingScheme)
  // while every goal is paused and excluded, so including a goal in bidding is an
  // explicit choice. A goal spends nothing by itself.
  const includeInBidding = z.boolean().prefault(false).describe("True creates the goal Active and counted by automated bidding (such as Maximize conversions) across the account. False keeps it Paused and excluded from bidding.");
  for (const [kind, operation, field, text] of [
    ["uet_tag", "adduettags", "UetTags", "Create a UET tag configuration. Nothing is installed on a website. Preview by default."],
    ["conversion_goal", "addconversiongoals", "ConversionGoals", "Create a conversion goal configuration, scoped to the account. It is created Paused and excluded from bidding unless includeInBidding is true. No event is sent. Preview by default."],
  ] as const) add(`create_${kind}`, text, { ...account, data: native, ...(kind === "conversion_goal" ? { includeInBidding } : {}), confirm }, async a => {
    scope(a); const data = payload(a.data, a, true, false);
    if (kind === "conversion_goal") { data.Scope = "Account"; data.Status = a.includeInBidding ? "Active" : "Paused"; data.ExcludeFromBidding = !a.includeInBidding; }
    const body = { [field]: [data] };
    if (!a.confirm) return preview(config, operation, body, data);
    await own(a); return applied(operation, await call(a, operation, body));
  });
  // Microsoft refuses a lone device criterion (2957): Computers, Smartphones and
  // Tablets go together, so a criterion set travels in one request.
  const criteria = z.union([native, z.array(native).min(1).max(10)]).describe("One native criterion object, or a set of up to 10 that Microsoft requires in one request (device criteria: Computers, Smartphones and Tablets together). Read bing_get_write_schema first.");
  for (const isGroup of [false, true]) for (const update of [false, true]) {
    const level = isGroup ? "ad group" : "campaign";
    add(`${update ? "update" : "add"}_${isGroup ? "ad_group" : "campaign"}_targeting`, `${update ? "Update" : "Add"} native ${level} targeting criteria, one or a set sent together. Read current targeting first. Use Targets for demographic, location, device and genre criteria and Audience for audience associations. Criteria that are not sent are left unchanged. Preview by default.`, {
      ...(isGroup ? group : campaign),
      criterionType: z.enum(["Targets", "Audience", "Webpage", "ProductPartition"]).describe("Write category: Targets for demographics, location and devices; Audience for audience associations. Reads use the specific criterion type."),
      data: criteria, confirm,
    }, async a => {
      scope(a);
      const parentField = isGroup ? "AdGroupId" : "CampaignId"; const parentId = isGroup ? a.adGroupId : a.campaignId;
      const items = (Array.isArray(a.data) ? a.data : [a.data]).map(raw => {
        const data = payload(raw, a, !update, false);
        if (data[parentField] != null && String(data[parentField]) !== parentId) throw new Error("Microsoft Advertising criterion parent mismatch.");
        data[parentField] = parentId;
        if (update) bingId(data.Id);
        return data;
      });
      const op = `${update ? "update" : "add"}${isGroup ? "adgroup" : "campaign"}criterions` as BingOperation;
      const body = { CriterionType: a.criterionType, [isGroup ? "AdGroupCriterions" : "CampaignCriterions"]: items };
      if (!a.confirm) return preview(config, op, body);
      await own(a, isGroup ? "group" : "campaign"); return applied(op, await call(a, op, body));
    });
  }

  add("apply_customer_list_user_data", "Add or remove people on an account-owned customer list (CustomerList audience). Emails are normalized and SHA-256 hashed by this server; the preview and the answer carry counts, never the addresses or hashes. Microsoft accepts emails only. Customer data needs Microsoft's Customer Match terms: accepted once in the Microsoft Advertising web app, or through acceptCustomerMatchTerms on behalf of an account owner who explicitly agreed. A list serves only once Microsoft matches at least 300 people. Preview by default.", {
    ...account,
    audienceId: id("ID of a CustomerList audience owned by the selected account."),
    actionType: z.enum(["Add", "Remove"]).prefault("Add").describe("Add uploads people; Remove takes them off the list."),
    members: z.array(z.object({ email: z.string().trim().min(3).max(320).describe("Email address of a person who gave consent. Hashed with SHA-256 by this server before upload.") }).strict()).min(1).max(1000).describe("People who agreed to it, one email each, up to 1,000 per call. Raw addresses are never sent to Microsoft or returned."),
    acceptCustomerMatchTerms: z.boolean().optional().describe("True only when the account owner explicitly accepts Microsoft's Customer Match terms for this upload. Omit it when they were accepted in the web app; false makes Microsoft refuse the upload."),
    confirm,
  }, async a => {
    scope(a);
    const items = (a.members as { email: string }[]).map(m => hashEmail(m.email));
    const summary = {
      audienceId: a.audienceId, actionType: a.actionType, members: items.length, hashing: "SHA-256 of the trimmed, lowercased email",
      acceptCustomerMatchTerms: a.acceptCustomerMatchTerms ?? "not sent: Microsoft uses the terms acceptance recorded on the account and refuses the upload if there is none",
    };
    if (!a.confirm) return { ...preview(config, "applycustomerlistuserdata", {}), body: undefined, ...summary };
    await own(a);
    const lists = list(await call(a, "getaudiencesbyids", { AudienceIds: [a.audienceId], Type: "CustomerList" }), "Audiences");
    if (!lists.some(r => String(r.Id) === a.audienceId && r.Scope === "Account" && String(r.ParentId) === a.accountId)) throw new Error("This audience is not a customer list owned by the selected account. Nothing was uploaded.");
    const r = await call(a, "applycustomerlistuserdata", { CustomerListUserData: {
      ActionType: a.actionType, AudienceId: a.audienceId, CustomerListItemSubType: "Email", CustomerListItems: items,
      ...(a.acceptCustomerMatchTerms === undefined ? {} : { AcceptCustomerMatchTerm: a.acceptCustomerMatchTerms }),
    } });
    return { ...applied("applycustomerlistuserdata", r), ...summary };
  });

  // Negative keywords and ad extensions attach to an owned campaign or ad group,
  // never to the account, which would also reach campaigns that were not chosen.
  add("add_negative_keywords", "Add negative keywords to an owned campaign or ad group. Exact or Phrase match only. Existing negative keywords are kept. Preview by default.", {
    ...parent,
    keywords: z.array(z.object({ text: z.string().trim().min(1).max(100).describe("Negative keyword text."), matchType: z.enum(["Exact", "Phrase"]).describe("Match type.") }).strict()).min(1).max(100).describe("Negative keywords and their match types, up to 100."),
    confirm,
  }, async a => {
    scope(a); const target = entityOf(a);
    const body = { EntityNegativeKeywords: [{ EntityId: target.EntityId, EntityType: target.EntityType, NegativeKeywords: (a.keywords as { text: string; matchType: string }[]).map(k => ({ Text: k.text, MatchType: k.matchType })) }] };
    if (!a.confirm) return preview(config, "addnegativekeywordstoentities", body);
    await own(a, target.level); return applied("addnegativekeywordstoentities", await call(a, "addnegativekeywordstoentities", body));
  });
  add("create_ad_extension", "Create one ad extension (asset) in the account library: sitelink, callout, structured snippet, image, call, price, promotion, logo and other native types. It serves only once attached with bing_associate_ad_extension, under that campaign's or ad group's own status. Preview by default.", { ...account, data: native, confirm }, async a => {
    scope(a); const data = payload(a.data, a, true, false);
    if (!EXTENSION_TYPES.includes(data.Type as typeof EXTENSION_TYPES[number])) throw new Error(`Microsoft Advertising ad extension Type must be one of ${EXTENSION_TYPES.join(", ")}.`);
    // Extensions have no paused state: delivery follows the entity they are attached to.
    if (data.Status != null) throw new Error("Omit Status: an ad extension serves only through the campaign or ad group it is attached to.");
    const body = { AccountId: a.accountId, AdExtensions: [data] };
    if (!a.confirm) return preview(config, "addadextensions", body);
    await own(a); return applied("addadextensions", await call(a, "addadextensions", body));
  });
  add("associate_ad_extension", "Attach an account ad extension to an owned campaign or ad group. Account-level association is not exposed. Preview by default.", {
    ...parent, adExtensionId: id("Numeric ID of an ad extension in the selected account."), confirm,
  }, async a => {
    scope(a); const target = entityOf(a);
    const body = { AccountId: a.accountId, AssociationType: target.EntityType, AdExtensionIdToEntityIdAssociations: [{ AdExtensionId: a.adExtensionId, EntityId: target.EntityId }] };
    if (!a.confirm) return preview(config, "setadextensionsassociations", body);
    await own(a, target.level); return applied("setadextensionsassociations", await call(a, "setadextensionsassociations", body));
  });
}
