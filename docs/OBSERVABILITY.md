# Operational Observability

TrendRelay intentionally disables n8n execution payload persistence (`saveDataSuccessExecution: "none"`, `saveDataErrorExecution: "none"`, `saveManualExecutions: false`) to minimize stored data and credential exposure. Instead, operational visibility comes from three sanitized, structured sources.

---

## 1. Per-Cycle Response Metrics (`WF-01` & `POST /v1/publish`)

Every successful `POST /v1/publish` response and `WF-01`'s `Validate Coordinator Response` node emit a sanitized summary containing zero credentials or raw upstream error text:

```json
{
  "ok": true,
  "operation_id": "wf01-exec-41-1765785277",
  "execution_timestamp": "2026-12-15T07:54:37.504Z",
  "rss_items_fetched": 15,
  "eligible_candidates": 15,
  "duplicate_candidates": 4,
  "new_publications": 3,
  "published": 3,
  "skipped": 4,
  "telegram_message_ids": ["16", "17", "18"],
  "remaining_daily_budget": 23,
  "stop_reason": "CYCLE_CAP_REACHED",
  "failure_reason": null
}
```

| Field | Interpretation |
| --- | --- |
| `rss_items_fetched` | Raw RSS items returned by n8n `rssFeedRead` |
| `eligible_candidates` | Validated, in-window (`<= 24h`) items forwarded to Coordinator (`<= 25`) |
| `duplicate_candidates` | Candidates skipped due to existing or intra-batch `post_id` or `article_key` match |
| `new_publications` | Actual confirmed Telegram messages delivered in this cycle (`0..3`) |
| `telegram_message_ids` | Exact Telegram message IDs confirmed by `api.telegram.org` |
| `remaining_daily_budget` | Remaining UTC daily slots (`maxPostsPerDay - used`) |
| `stop_reason` | `CYCLE_CAP_REACHED` (hit 3), `DAILY_BUDGET_EXCEEDED` (hit 30/day), or `CANDIDATES_EXHAUSTED` |
| `failure_reason` | `null` on success; fixed sanitized error code on failure |

---

## 2. Live Structured Coordinator Logs (`wrangler tail`)

On every `/v1/publish` call (success or error), `coordinator/src/durable-object.js` emits one structured JSON line (`event: "publish_cycle"`) that you can stream in real time without touching n8n execution storage:

```bash
cd coordinator
npx wrangler tail --format json
```

Cloudflare automatically redacts `Authorization` headers in `wrangler tail` output, and TrendRelay never logs secrets, bot tokens, or raw article HTML. Each tail event also reports per-invocation `cpuTime` and `wallTime` for monitoring headroom under the `10 ms` Workers Free Plan CPU limit.

---

## 3. On-Demand Health Check (`GET /v1/status`) & Incident Table (`WF-02`)

- **Coordinator health & lock check:** Poll `GET /v1/status` with `COORDINATOR_API_KEY` to inspect `daily_budget_used`, `remaining_daily_budget`, `unresolved_count`, `operating_window.publish_active`, `operating_window.maintenance_active`, and `mutation_guard.locked` / `unresolved_reason`.
- **n8n incident log:** Whenever `WF-01` or `WF-03` throws an error, `WF-02` inserts a sanitized row `{ text, execution_id, recorded_at }` into `trendrelay_incidents` (throttled to at most once per hour).
- **Administrative audit log:** Every `/v1/reconcile`, `/v1/admin/delete-synthetic-qa`, and `/v1/admin/takedown` operation writes an immutable record to the `reconciliation_audit` table inside the Durable Object's SQLite database.
