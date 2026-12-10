# Changelog

## 1.1.0 - 2026-12-10 - Deletions, negative keywords, ad extensions and location search
- Add `bing_search_locations`: find Microsoft location IDs for countries by ISO code, and for regions, cities and postal codes by English name within a country, from Microsoft's current geographic targeting file.
- Add `bing_get_negative_keywords` and `bing_add_negative_keywords` for an owned campaign or ad group, Exact or Phrase match.
- Add `bing_get_ad_extensions`, `bing_create_ad_extension` and `bing_associate_ad_extension`: ad extensions (assets) are created in the account library without a status and attached only to an owned campaign or ad group.
- Add `bing_delete_campaign` and `bing_delete_ad_group`. The preview states that Microsoft cannot restore the entity; the confirmed call reads ownership first and reads the entity back afterwards.
- Add `bing_apply_customer_list_user_data` to add or remove people on an account-owned customer list. Emails are normalized and hashed with SHA-256 by the server; previews and results carry counts only.
- `bing_create_conversion_goal` takes `includeInBidding` (default false). True creates the goal Active and counted by automated bidding, which Maximize conversions campaigns need.
- Targeting write tools accept a set of up to 10 criteria sent in one request. Microsoft refuses a lone device criterion, so Computers, Smartphones and Tablets travel together.
- A write that Microsoft refuses entirely, with an HTTP 4xx or with PartialErrors and no returned ID, now reports `outcome: "rejected"` and `applied: false`. A write applied for only some items reports `applied: "partial"` with the answer kept, and a write with every ID returned reports its errors as `warnings`.
- Provider errors now name the field path next to the numeric code and symbol. Free-form provider messages are still never returned.
- Campaign reads request lifetime budget and bid strategy fields, so lifetime-budget campaigns are listed and Target impression share and Maximize conversion value strategies no longer read back null. Asset group reads return search themes and URL fields.
- `bing_get_audiences` reads custom, in-market and product audiences under Microsoft's audience type names, and adds impression-based remarketing lists and custom segments. `bing_get_targeting` adds combined lists, customer lists, similar and impression-based remarketing lists, and genre criteria.
- Campaign type `App` is accepted. Image sub types written `ImageMedia4x1` or `ImageMedia1x2` are sent with the upper-case X that Microsoft accepts.
- `bing_import_video` says when Microsoft returned an existing video for the same source URL instead of importing a new one.
- Update the lockfile to `hono` 4.13.24, `@hono/node-server` 2.1.11 and `cross-spawn` 7.1.2, which fix the advisories GHSA-ghv9-86vm-4v8m, GHSA-jpvv-r467-5p4w and GHSA-4m76-xfj5-7975 among others. `npm audit --omit=dev` reports no vulnerability again.

## 1.0.2 - 2026-11-08 - Maintainer metadata update
- List the getmcpads team as maintainer in `package.json`, the README and `SOURCE_SYNC.md`.
- No change to tools, parameters, descriptions or runtime behaviour.

## 1.0.1 - 2026-10-26 - Zod 4 security update
- Update `zod` to 4.6.7. Every Zod release before 4.6.6 is covered by the high-severity advisory GHSA-mrhx-c7xc-m3w5: validating an oversized constrained collection can exhaust memory, and no Zod 3 release carries the fix. `npm audit --omit=dev` reports no vulnerability again.
- Keep the Zod 3 validation behaviour. A parameter default is still validated and completed before use, so an omitted object must still supply its required fields.
- Keep each parameter's own description when the parameter is optional or has a default. Zod 4 stores a description on the wrapped schema only, so the shared fallback description could otherwise replace it.
- Tool names, parameters and descriptions published over MCP are unchanged. `server-card.json` is regenerated with Zod 4's JSON Schema output, which spells some constraints differently.

## 1.0.0 - 2026-10-23 - First standalone release
- First standalone release, ported from the native Microsoft Advertising tools of the getmcpads gateway at revision 3e1c2c8.
- 20 read tools: account discovery, campaigns, ad groups, ads, keywords, targeting, audiences, UET tags, conversion goals, media, videos, Performance Max asset groups, image inventory, write and report schemas, and asynchronous reports.
- 23 write tools, disabled by default: create and update campaigns, ad groups, ads, keywords and audiences, targeting criteria, asset groups, UET tags and conversion goals, renames, image upload and video import. Every write previews unless `confirm: true`; new entities are created Paused.
- Credentials come from `BING_ADS_*` environment variables. Access tokens are renewed from the refresh token in memory only.
- Explicit account allowlist with an owning-customer check, fixed API and token hosts, no redirects, timeouts, bounded responses and credential redaction.
- Requires Node.js 22.23.4, 24.22.1, 26.12.1 or a newer release of those lines, and warns on stderr otherwise.
