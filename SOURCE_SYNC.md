# Source synchronization

Reviewed on 2026-12-10 against getmcpads gateway revision `c1b22d03`
(`apps/mcp/src/sources/bing_ads`). Previous review: 2026-10-23, revision
`3e1c2c8`.

## Synchronized in 1.1.0

- New tools: `bing_search_locations`, `bing_get_negative_keywords`,
  `bing_add_negative_keywords`, `bing_get_ad_extensions`,
  `bing_create_ad_extension`, `bing_associate_ad_extension`,
  `bing_delete_campaign`, `bing_delete_ad_group` and
  `bing_apply_customer_list_user_data`, with their REST v13 operations.
- Write settlement: an HTTP 4xx or a refusal of every item is reported as
  rejected, a partly applied write keeps its answer and is never replayed, and
  errors on a fully applied write are warnings. Errors carry the field path.
- `includeInBidding` on conversion goals, criterion sets on targeting writes,
  the `App` campaign type, upper-case image sub types, extra campaign and asset
  group fields, audience type names and the added audience and criterion types,
  and the reused video notice on video import.

## Synchronized in 1.0.0

- The 42 native `bing_` tools of the gateway, with their names, parameters,
  ownership checks, preview behaviour and paused creation: 19 reads and 23 writes.
- The REST v13 transport: fixed operation list, scope headers, extra returned
  fields, HTTP 200 error bodies, PartialErrors kept with successful IDs, numeric
  error codes without provider messages, and no retry.
- Account discovery through GetUser and SearchAccounts, with full pagination and
  repeated-page detection.
- The refresh-token grant for Microsoft and Google identities.
- Asynchronous reports: pinned report types and columns, signed receipts, ZIP
  and CSV parsing with UTF-8 and UTF-16 byte-order marks, the 2,000-row cap and
  the report host check.
- The pinned write schemas (`src/schema.json`, checked 2026-09-11) and report
  columns (`src/report-columns.json`).
- The image inventory behind `bing_list_ad_creatives`.

## Added in the standalone server

- `bing_list_accounts`, so account discovery is reachable without the hosted
  account selection. It returns only configured accounts.
- `BING_ADS_*` configuration validated at startup, an account allowlist with an
  owning-customer check in the client as well as the tools, and a write gate in
  the client.
- `redirect: "error"` on every request, one host list, response size limits,
  private-address checks on report and video URLs, redaction of tool results,
  exact 64-bit IDs from JSON, and a ZIP reader without a third dependency.
- Report receipts signed with a per-process key instead of the hosted key.
- Strict tool input schemas: an undeclared argument is refused over MCP.
- The location file is fetched with `redirect: "error"` from an Azure blob
  host only, as declared in `src/hosts.ts`, and expanded through `node:zlib`.
- Customer list emails are hashed with `node:crypto` instead of Web Crypto.

## Hosted only

Billing, plans and the production write release flag, workspaces and stored
account selection, the OAuth browser flow and token storage, request metering,
creative galleries, MCP Apps UI, the Launcher, alerts, Google Sheets exports,
client memory, telemetry, partner integrations and the discovery meta-tools are
outside this synchronization. The Launcher steps, campaign duplication and
reviewed contracts that use the new writes in the hosted product are also not
part of this server.

Validation uses synthetic data. No live advertising request or write is made by
the test suite. The generated server-card.json is the source of truth for this
revision's tool schemas.

Maintainer: the getmcpads team. Contact: hello@getmcpads.com.
