# Reusable n8n Workflows

TrendRelay ships four deterministic, inactive n8n workflows generated from tested CommonJS modules via `npm run build` (`scripts/build-workflows.js`). Every workflow uses:

- `timezone: "UTC"`
- `executionTimeout: 180` (seconds)
- `saveDataErrorExecution: "none"`, `saveDataSuccessExecution: "none"`, `saveManualExecutions: false`
- `retryOnFail: false` on every external HTTP / RSS node
- `active: false` and disabled `Schedule Trigger` nodes by default
- Zero embedded credentials and zero pinned data

![TrendRelay Four Reusable Workflows](../assets/diagrams/workflows-overview.svg)

---

## WF-01 — News Publisher

- **Export:** [`workflows/news-publisher.json`](../workflows/news-publisher.json) (`11` nodes)
- **Triggers:** `Manual Trigger` (active) and `Schedule Trigger` (`disabled: true` by default; recommended 15–60 min interval once authorized)
- **Credential Required:** `Coordinator API Auth` (`httpHeaderAuth` with `Authorization: Bearer <COORDINATOR_API_KEY>`) bound on `Publish via Coordinator`
- **Error Workflow:** Bind `WF-02` in workflow settings

### Node Pipeline
1. **Source Configuration (`code`):** Emits the workflow's source, limit, gate, and operating-window configuration JSON (`mode: "synthetic"` by default).
2. **Synthetic Mode (`if`):** Routes `mode === "synthetic"` to **Synthetic Preview** (in-memory formatting of local fixtures with zero network or Telegram side effects) and `mode === "production"` to the production gate chain.
3. **Production Acceptance Gate (`code`):** Enforces `mode === "production"`, `techmemeProductionGate()` (all verification flags + source-use basis + active bounded UTC operating window with `>= 24h` maintenance drain), private channel format (`/^-100[0-9]+$/`), and HTTPS `coordinator_url`.
4. **Techmeme Access Gate (`code`):** Verifies `source_type === "techmeme_rss"`, exact official `feed_url`, and `techmeme_access_approved === true`.
5. **Fetch Techmeme RSS (`rssFeedRead` v1.2):** Fetches `={{ $json.feed_url }}` with `ignoreSSL: false` and `retryOnFail: false`.
6. **Normalize Filter Prepare Batch (`code`):** Normalizes RSS items, validates canonical Techmeme permalinks and timestamps, filters to `<= max_age_hours` (24h), sorts newest-first, caps candidates at `max_candidates_per_request` (`25`, **never** truncating to 3 before deduplication), and constructs `timestamp_sec`, `request_id`, `owner_id`, and `body`.
7. **Publish via Coordinator (`httpRequest` v4.2):** Sends `POST <coordinator_url>/v1/publish` with `followRedirects: false`, `timeout: 15000`, and `retryOnFail: false`.
8. **Validate Coordinator Response (`code`):** Fails closed on non-`ok` or non-array responses (sanitizing error codes to `[A-Z0-9_]` max 64 chars) and emits per-cycle visibility metrics (`rss_items_fetched`, `eligible_candidates`, `duplicate_candidates`, `new_publications`, `telegram_message_ids`, `remaining_daily_budget`, `stop_reason`, `execution_timestamp`).

---

## WF-02 — Error Handler

- **Export:** [`workflows/error-handler.json`](../workflows/error-handler.json) (`4` nodes)
- **Trigger:** Native `Error Trigger` (invoked automatically by n8n when `WF-01` or `WF-03` fails)
- **Credential Required:** None when `Operational Alert` remains disabled (recommended default)

### Node Pipeline
1. **Error Trigger (`errorTrigger`):** Captures failed workflow execution metadata.
2. **Sanitized Alert (`code`):** Applies a 1-hour static-data throttle and emits a fixed sanitized message (`execution_id` stripped to `[a-zA-Z0-9_-]`, max 80 chars) without copying raw stack traces, headers, or upstream bodies.
3. **Record Sanitized Incident (`dataTable`):** Inserts `{ text, execution_id, recorded_at }` into your `trendrelay_incidents` Data Table (`YOUR_DATA_TABLE_ID`).
4. **Operational Alert (`telegram`, `disabled: true`):** Optional notification node, disabled by default to preserve zero Telegram credentials in n8n.

---

## WF-03 — Retention Maintenance

- **Export:** [`workflows/retention-maintenance.json`](../workflows/retention-maintenance.json) (`6` nodes)
- **Triggers:** `Manual Trigger` and `Schedule Trigger` (hourly, `disabled: true` by default)
- **Credential Required:** `Coordinator API Auth` bound on `Run Retention via Coordinator`
- **Error Workflow:** Bind `WF-02` in workflow settings

### Node Pipeline
1. **Maintenance Configuration (`code`):** Runs `techmemeMaintenanceGate(c)` (allows execution during both active publishing and the `>= 24h` post-publish retention-drain window, failing closed outside the maintenance cutoff) and verifies HTTPS `coordinator_url`.
2. **Prepare Retention Request (`code`):** Builds unique `request_id`, `owner_id`, `timestamp_sec`, and `{ max_batch: 10 }`.
3. **Run Retention via Coordinator (`httpRequest` v4.2):** Calls `POST <coordinator_url>/v1/retention/run` with `retryOnFail: false`. The Coordinator deletes expired (`>= 24h`) confirmed Telegram messages first, then performs explicit-null source-field erasure while protecting unresolved deliveries and `PROTECTED_MESSAGE_IDS`.
4. **Validate Retention Response (`code`):** Verifies `ok === true` and `Array.isArray(res.retired_ids)` and outputs `{ ok, operation_id, purged_retired_rows, retired_count, retired_ids }`.

---

## WF-04 — Synthetic Smoke Test

- **Export:** [`workflows/telegram-smoke-test.json`](../workflows/telegram-smoke-test.json) (`4` nodes)
- **Trigger:** `Manual Trigger` only (no schedule)
- **Credential Required:** `Coordinator API Auth` bound on `Publish Synthetic via Coordinator`

### Node Pipeline
1. **Manual Trigger (`manualTrigger`):** Operator-initiated execution.
2. **Build Synthetic QA Request (`code`):** Generates fresh timestamps for three manifest-authorized fictional items (`techmeme:000000/p921`, `p922`, `p923`) using reserved `example.com` URLs—two with external links (Layout A) and one Techmeme-only fallback (Layout B).
3. **Publish Synthetic via Coordinator (`httpRequest` v4.2):** Calls `POST https://YOUR_COORDINATOR_URL/v1/publish` with `synthetic: true` and `retryOnFail: false`.
4. **Validate Coordinator Response (`code`):** Verifies `ok === true && synthetic === true` and returns `{ synthetic, operation_id, results }`.

---

## Required Placeholders Checklist

Before running imported workflows, replace these placeholders in your n8n UI (never commit live values back to Git):

| Placeholder | Workflow(s) | Replace With |
| --- | --- | --- |
| `https://YOUR_COORDINATOR_URL` | `WF-01`, `WF-03`, `WF-04` | Your deployed Cloudflare Worker `https://...` origin |
| `YOUR_TELEGRAM_CHAT_ID` | `WF-01`, `WF-03` | Your private Telegram channel ID (`-100xxxxxxxxxx`) |
| `YOUR_DATA_TABLE_ID` | `WF-02` | Your `trendrelay_incidents` n8n Data Table ID |
| `YOUR_OPERATIONS_CHAT_ID` | `WF-02` (only if enabling optional alert) | Private ops chat ID (node stays disabled by default) |
| HTTP Header Auth Credential | `WF-01`, `WF-03`, `WF-04` | `Coordinator API Auth` (`Authorization: Bearer <COORDINATOR_API_KEY>`) |
