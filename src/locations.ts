/**
 * bing-ads-mcp-server: an open-source MCP server for Microsoft Advertising (Bing Ads API).
 * Copyright 2026 GetMCPAds. https://www.getmcpads.com
 * SPDX-License-Identifier: Apache-2.0
 *
 * Microsoft's geographic targeting catalog has no search operation.
 * GetGeoLocationsFileUrl returns a temporary link to one CSV file (version 2.0,
 * GZip) with Location Id, Bing Display Name (most to least specific, joined by
 * |), Location Type, Replaces, Status and AdWords Location Id, in no guaranteed
 * row order and with columns that may be added. The file is streamed once per
 * lookup and only the rows asked for are kept.
 */
import { Readable, pipeline, type Transform } from "node:stream";
import { createGunzip } from "node:zlib";
import { LOCATION_FILE_HOST } from "./hosts.js";

export type LocationQuery = { kind: "region" | "city" | "postal_code"; name: string; countryCode: string };
export type LocationRow = { locationId: string; displayName: string; type: string };
export type LocationAnswer = { countries: { countryCode: string; candidates: LocationRow[] }[]; places: (LocationQuery & { candidates: LocationRow[] })[] };

// Country names as Microsoft lists its country codes (Geographical Location
// Codes guide). The file carries no ISO code: a country is known by its English
// display name, this list's or the one Intl gives.
const DOC = "AF Afghanistan|AL Albania|DZ Algeria|AS American Samoa|AD Andorra|AO Angola|AI Anguilla|AQ Antarctica|AG Antigua and Barbuda|AR Argentina|AM Armenia|AW Aruba|AU Australia|AT Austria|AZ Azerbaijan|BS Bahamas, The|BH Bahrain|BD Bangladesh|BB Barbados|BY Belarus|BE Belgium|BZ Belize|BJ Benin|BM Bermuda|BT Bhutan|BO Bolivia|AN Bonaire, Curaçao, Saba, Sint Eustatius, Sint Maarten|BA Bosnia and Herzegovina|BW Botswana|BR Brazil|BN Brunei|BG Bulgaria|BF Burkina Faso|BI Burundi|CV Cabo Verde|KH Cambodia|CM Cameroon|CA Canada|KY Cayman Islands|CF Central African Republic|TD Chad|CL Chile|CN China|CX Christmas Island|CC Cocos (Keeling) Islands|CO Colombia|KM Comoros|CG Congo|CD Congo (DRC)|CK Cook Islands|CR Costa Rica|CI Côte d'Ivoire|HR Croatia|CY Cyprus|CZ Czech Republic|DK Denmark|DJ Djibouti|DM Dominica|DO Dominican Republic|EC Ecuador|EG Egypt|SV El Salvador|GQ Equatorial Guinea|ER Eritrea|EE Estonia|ET Ethiopia|FK Falkland Islands|FO Faroe Islands|FJ Fiji Islands|FI Finland|FR France|GF French Guiana|PF French Polynesia|GA Gabon|GM Gambia, The|GE Georgia|DE Germany|GH Ghana|GI Gibraltar|GR Greece|GL Greenland|GD Grenada|GP Guadeloupe|GU Guam|GT Guatemala|GN Guinea|GW Guinea-Bissau|GY Guyana|HT Haiti|HN Honduras|HK Hong Kong SAR|HU Hungary|IS Iceland|IN India|ID Indonesia|IQ Iraq|IE Ireland|IL Israel|IT Italy|JM Jamaica|JP Japan|JO Jordan|KZ Kazakhstan|KE Kenya|KI Kiribati|KR Korea|KW Kuwait|KG Kyrgyzstan|LA Laos|LV Latvia|LB Lebanon|LS Lesotho|LR Liberia|LY Libya|LI Liechtenstein|LT Lithuania|LU Luxembourg|MO Macao SAR|MK North Macedonia, Former Yugoslav Republic of|MG Madagascar|MW Malawi|MY Malaysia|MV Maldives|ML Mali|MT Malta|MH Marshall Islands|MQ Martinique|MR Mauritania|MU Mauritius|YT Mayotte|MX Mexico|FM Micronesia|MD Moldova|MC Monaco|MN Mongolia|ME Montenegro|MS Montserrat|MA Morocco|MZ Mozambique|MM Myanmar|NA Namibia|NR Nauru|NP Nepal|NL Netherlands|NC New Caledonia|NZ New Zealand|NI Nicaragua|NE Niger|NG Nigeria|NU Niue|NF Norfolk Island|MP Northern Mariana Islands|NO Norway|OM Oman|PK Pakistan|PW Palau|PS Palestinian Authority|PA Panama|PG Papua New Guinea|PY Paraguay|PE Peru|PH Philippines|PN Pitcairn Islands|PL Poland|PT Portugal|PR Puerto Rico|QA Qatar|RE Reunion|RO Romania|RU Russia|RW Rwanda|SH Saint Helena|KN Saint Kitts and Nevis|LC Saint Lucia|PM Saint Pierre and Miquelon|VC Saint Vincent and the Grenadines|WS Samoa|SM San Marino|ST Sao Tomé and Príncipe|SA Saudi Arabia|SN Senegal|RS Serbia|SC Seychelles|SL Sierra Leone|SG Singapore|SK Slovakia|SI Slovenia|SB Solomon Islands|SO Somalia|ZA South Africa|ES Spain|LK Sri Lanka|SR Suriname|SZ Swaziland|SE Sweden|CH Switzerland|TW Taiwan|TJ Tajikistan|TZ Tanzania|TH Thailand|TL Timor-Leste|TG Togo|TK Tokelau|TO Tonga|TT Trinidad and Tobago|TN Tunisia|TR Türkiye|TM Turkmenistan|TC Turks and Caicos Islands|TV Tuvalu|UG Uganda|UA Ukraine|AE United Arab Emirates|GB United Kingdom|US United States|UY Uruguay|UZ Uzbekistan|VU Vanuatu|VA Vatican City|VE Venezuela|VN Vietnam|VG Virgin Islands, British|VI Virgin Islands, U.S.|WF Wallis and Futuna|YE Yemen|ZM Zambia|ZW Zimbabwe";
const COUNTRY_NAMES: Record<string, string> = Object.fromEntries(DOC.split("|").map(e => [e.slice(0, 2), e.slice(3)]));

/** Accent, case and punctuation insensitive form of a place name. */
export const norm = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/&/g, " and ").replace(/\bst\.?\s/g, "saint ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const regionNames = (() => { try { return new Intl.DisplayNames(["en"], { type: "region" }); } catch { return null; } })();
const countryNames = (cc: string) => new Set([COUNTRY_NAMES[cc], (() => { try { return regionNames?.of(cc); } catch { return undefined; } })()].filter((x): x is string => !!x).map(norm));
// Types Microsoft names in the file: City, County, Country, MetroArea, PostalCode, State (SubGeography in the API).
const typeOf = (t: string) => t.toLowerCase().replace(/[^a-z]/g, "");
const REGION = new Set(["state", "subgeography", "region", "province"]);
const postal = (s: string) => s.toUpperCase().replace(/\s+/g, "");
/** Upper bound of the expanded file, and of candidates kept per query. */
export const MAX_LOCATION_FILE_BYTES = 400 * 1024 * 1024;
const MAX_CANDIDATES = 20;
const LOCATION_FILE_TIMEOUT_MS = 90_000;

/** One CSV line: quoted fields may hold commas and doubled quotes. */
export function csvLine(line: string): string[] {
  const out: string[] = []; let cur = "", quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') quoted = false; else cur += ch; }
    else if (ch === '"') quoted = true; else if (ch === ",") { out.push(cur); cur = ""; } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** The link Microsoft returned is data: only an HTTPS Azure blob without credentials or port is fetched. */
export function checkLocationFileUrl(raw: unknown): URL {
  let url: URL | null = null;
  try { url = typeof raw === "string" ? new URL(raw) : null; } catch { url = null; }
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port || !LOCATION_FILE_HOST.test(url.hostname)) {
    throw new Error("Microsoft Advertising returned an unexpected location file link. Nothing was downloaded.");
  }
  return url;
}

/** Lines of the file, gzip or plain text, never more than MAX_LOCATION_FILE_BYTES once expanded. */
async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const first = await reader.read();
  if (first.done) return;
  const head = first.value;
  const source = Readable.from((async function* () {
    yield head;
    for (;;) { const r = await reader.read(); if (r.done) return; yield r.value; }
  })(), { objectMode: false });
  const gzip = head[0] === 0x1f && head[1] === 0x8b;
  const text: Readable | Transform = gzip ? pipeline(source, createGunzip(), () => undefined) : source;
  const decoder = new TextDecoder("utf-8");
  let carry = "", bytes = 0;
  try {
    for await (const chunk of text as AsyncIterable<Uint8Array>) {
      bytes += chunk.byteLength;
      if (bytes > MAX_LOCATION_FILE_BYTES) throw new Error("Microsoft's location file is larger than expected; nothing was matched.");
      carry += decoder.decode(chunk, { stream: true });
      const parts = carry.split(/\r?\n/);
      carry = parts.pop() ?? "";
      yield* parts;
    }
  } finally {
    text.destroy();
    await reader.cancel().catch(() => undefined);
  }
  carry += decoder.decode();
  if (carry) yield carry;
}

/** Active rows of the file matching each country code, and each place by name within its country. */
export async function searchLocations(fileUrl: unknown, countries: string[], places: LocationQuery[]): Promise<LocationAnswer> {
  const url = checkLocationFileUrl(fileUrl);
  let res: Response;
  try {
    res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(LOCATION_FILE_TIMEOUT_MS) });
  } catch {
    throw new Error("Microsoft's location file could not be downloaded. Try again for a fresh link.");
  }
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`Microsoft's location file could not be read (HTTP ${res.status}).`);
  }
  const wanted = new Map(countries.map(cc => [cc, countryNames(cc)]));
  const asks = places.map(p => {
    const [name, ...within] = p.name.split(",").map(norm).filter(Boolean);
    return { p, name: p.kind === "postal_code" ? postal(p.name) : name, within: p.kind === "city" ? within : [], names: countryNames(p.countryCode), candidates: [] as LocationRow[] };
  });
  const byName = new Map<string, typeof asks>();
  for (const a of asks) byName.set(`${a.p.kind}|${a.name}`, [...(byName.get(`${a.p.kind}|${a.name}`) ?? []), a]);
  const found = new Map(countries.map(cc => [cc, [] as LocationRow[]]));
  const kinds = new Set<string>([...(countries.length ? ["country"] : []), ...places.map(p => p.kind)]);
  let col: Record<string, number> | null = null;
  for await (const line of lines(res.body as ReadableStream<Uint8Array>)) {
    if (!line.trim()) continue;
    const cells = csvLine(line.replace(/^\uFEFF/, ""));
    if (!col) {
      col = Object.fromEntries(cells.map((c, i) => [c.trim(), i]));
      if (["Location Id", "Bing Display Name", "Location Type", "Status"].some(k => col![k] == null)) throw new Error("Microsoft's location file does not have the expected columns.");
      continue;
    }
    if (cells[col.Status!]?.trim() !== "Active") continue;
    const row: LocationRow = { locationId: (cells[col["Location Id"]!] ?? "").trim(), displayName: (cells[col["Bing Display Name"]!] ?? "").trim(), type: (cells[col["Location Type"]!] ?? "").trim() };
    // Only the kinds asked for are read further: most rows are postal codes of other countries.
    const type = typeOf(row.type);
    const kind = type === "postalcode" ? "postal_code" : type === "city" ? "city" : REGION.has(type) ? "region" : type === "country" ? "country" : null;
    if (!kind || !kinds.has(kind) || !/^\d+$/.test(row.locationId)) continue;
    if (kind === "country") { for (const [cc, names] of wanted) if (names.has(norm(row.displayName)) && found.get(cc)!.length < MAX_CANDIDATES) found.get(cc)!.push(row); continue; }
    const parts = row.displayName.split("|").map(s => s.trim()), country = norm(parts.at(-1) ?? "");
    for (const a of byName.get(`${kind}|${kind === "postal_code" ? postal(parts[0] ?? "") : norm(parts[0] ?? "")}`) ?? []) {
      if (!a.names.has(country) || a.candidates.length >= MAX_CANDIDATES) continue;
      // "Springfield, Missouri": the other names must be among the places the row is in.
      if (a.within.every(w => parts.slice(1, -1).some(x => norm(x) === w))) a.candidates.push(row);
    }
  }
  return { countries: countries.map(cc => ({ countryCode: cc, candidates: found.get(cc)! })), places: asks.map(a => ({ ...a.p, candidates: a.candidates })) };
}
