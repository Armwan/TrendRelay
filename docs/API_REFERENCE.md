# Coordinator HTTP API Reference

The TrendRelay Coordinator exposes a narrow, authenticated JSON HTTP API backed by a single named SQLite Durable Object (`coordinator/src/worker.js` and `coordinator/src/durable-object.js`). Unknown routes fail closed with `404 NOT_FOUND`.

---

## 1. Required Headers & Limits

| Header | Required On | Validation Rules |
| --- | --- | --- |
| `Authorization` | All routes | `Bearer <COORDINATOR_API_KEY>` on routine routes; `Bearer <COORDINATOR_ADMIN_API_KEY>` on admin routes. Constant-time comparison; secrets must be distinct and `>= 32` characters (`503` if misconfigured). |
| `X-TrendRelay-Timestamp` | All routes | UTC Unix epoch seconds (`^[0-9]{9,12}$`); max `±300s` clock skew (`401 EXPIRED_REQUEST_TIMESTAMP`). |
| `X-TrendRelay-Request-Id` | All `POST` routes | `^[A-Za-z0-9_.:-]{8,128}$`. Durable idempotency key scoped by `request_id + route_scope + sha256(body)`. |
| `X-TrendRelay-Owner-Id` | All `POST` routes | `^[A-Za-z0-9_.:-]{3,128}$`. Identifies caller execution (e.g. `wf01-exec-42`, `admin-operator`). |
| `Content-Type` | All `POST` routes | `application/json`. Streaming body cap: **`32 KiB`** (`413 PAYLOAD_TOO_LARGE`). |

---

## 2. Routine Endpoints (`COORDINATOR_API_KEY`)

### `GET /v1/status`
Returns sanitized operational health, daily budget accounting, operating-window status, and `mutation_guard` lock summary.

**Response (`200 OK`):**
```json
{
  "ok": true,
  "transport_mode": "production_telegram",
  "strict_synthetic_manifest": true,
  "utc_day": "2026-12-15",
  "daily_budget_used": 3,
  "daily_budget_limit": 30,
  "remaining_daily_budget": 27,
  "max_posts_per_cycle": 3,
  "max_candidates_per_request": 25,
  "allow_real_content": false,
  "operating_window": null,
  "unresolved_count": 0,
  "total_rows": 3,
  "mutation_guard": {
    "locked": false,
    "operation_type": null,
    "generation": 4,
    "external_io_dispatched": false,
    "unresolved_reason": null
  }
}
```

### `POST /v1/publish`
Validates up to `MAX_CANDIDATES_PER_REQUEST` (`25`) candidates within the `32 KiB` serialized body cap (`413 PAYLOAD_TOO_LARGE` if exceeded; item count does not guarantee that worst-case payloads with long titles/URLs or raw HTML fit inside `32 KiB` or `10 ms` CPU), sorts deterministically newest-first, skips active/unresolved durable and intra-batch `post_id`/`article_key` duplicates (retired rows clear `post_id`/`article_key` to `NULL` after 24h TTL or takedown deletion, with `MAX_NEWS_AGE_HOURS` guarding older reposts), reserves and publishes up to `MAX_POSTS_PER_CYCLE` (`3`) unseen items within the UTC daily budget (`30`), and halts fail-closed on any uncertain delivery.

- **Example request:** [`examples/publish-request.json`](../examples/publish-request.json)
- **Example response:** [`examples/publish-response.json`](../examples/publish-response.json)
- **Forbidden caller fields (`400 FORBIDDEN_CALLER_FIELD`):** `chat_id`, `chatId`, `text`, `reply_markup`, `parse_mode`, `techmeme_access_approved`, `techmeme_redistribution_approved`, `allow_real_content`, `single_writer_verified`, `quota_verified`, `deletion_process_verified`, `telegram_verified`, `fencing_token`, `generation`, `now`, `server_time`, `owner_override`.
- **Forbidden item fields (`400 FORBIDDEN_ITEM_FIELD`):** `chat_id`, `text`, `reply_markup`, `score`, `comments`.
- **Possible `stop_reason` values:** `"CYCLE_CAP_REACHED"`, `"DAILY_BUDGET_EXCEEDED"`, `"CANDIDATES_EXHAUSTED"`.

### `POST /v1/retention/run`
Purges prior-UTC-day `retired` rows, selects up to `max_batch` (clamped `1..30`, default `10`) confirmed `published` rows whose `reserved_at` is `>= RETENTION_TTL_HOURS` (24h) old, verifies Telegram deletion before erasing source fields to `NULL`, and refuses protected message IDs or unresolved deliveries.

- **Request:** `{ "max_batch": 10 }`
- **Response (`200 OK`):**
  ```json
  {
    "ok": true,
    "operation_id": "wf03-exec-12-1765785600",
    "purged_retired_rows": 2,
    "retired_ids": [1, 2]
  }
  ```

---

## 3. Administrative Endpoints (`COORDINATOR_ADMIN_API_KEY`)

Routine `COORDINATOR_API_KEY` credentials are rejected with `401 ADMIN_AUTHENTICATION_FAILED`.

### `POST /v1/reconcile`
Resolves an interrupted or uncertain publication row after manual operator inspection of the target Telegram channel. Records an immutable row in `reconciliation_audit` and releases `mutation_guard` (with a monotonic `generation` bump) only when zero unresolved rows remain.

- **Example request:** [`examples/reconcile-request.json`](../examples/reconcile-request.json)
- **Required preconditions:** Exact `row_id`, `expected_operation_id`, `expected_generation`, `expected_state`, `target_state` (`"published"` or `"retired"`), `verification_note` (`12..500` chars).
- **Additional guards:**
  - Refused (`409 RECONCILIATION_BLOCKED_ACTIVE_EXECUTION`) if external I/O is actively executing inside the Durable Object isolate.
  - Requires `operator_confirmed_process_halted: true` if `expected_state` is `send_in_progress` or `deletion_in_progress`.
  - Requires positive non-protected, non-duplicate `telegram_message_id` when `target_state === "published"`.

### `POST /v1/admin/takedown`
Performs an audited manual takedown of a confirmed `published` record: verifies exact `row_id` and `telegram_message_id`, refuses `PROTECTED_MESSAGE_IDS`, deletes the Telegram message first, erases source fields to `NULL`, preserves `utc_day` budget accounting, and writes to `reconciliation_audit`.

- **Example request:** [`examples/takedown-request.json`](../examples/takedown-request.json)
- **Allowed `reason` values:** `"upstream_retraction"`, `"publisher_request"`, `"owner_takedown"`, `"policy_removal"`.

### `POST /v1/admin/delete-synthetic-qa`
Deletes a single manifest-authorized synthetic test publication (`coordinator/src/synthetic-manifest.js`) while `ALLOW_REAL_CONTENT !== "true"`, verifying Telegram deletion before explicit-null erasure and audit logging. Returns `403 SYNTHETIC_QA_DELETE_DISABLED` when real-content publishing is active.

### `POST /v1/qa/cleanup`
Available **only** when `TRANSPORT_MODE === "cloud_qa_mock"` and `ALLOW_REAL_CONTENT !== "true"` (`403 QA_CLEANUP_NOT_ALLOWED` in `production_telegram` mode). Removes QA rows from the isolated mock ledger when zero unresolved operations exist.

---

## 4. Error Code Matrix

| HTTP | Error Code(s) | Meaning & Safe Caller Action |
| --- | --- | --- |
| `400` | `INVALID_REQUEST_BODY`, `FORBIDDEN_CALLER_FIELD`, `CANDIDATE_BATCH_LIMIT_EXCEEDED`, `INVALID_TECHMEME_URL`, `FORGED_POST_ID`, `FORGED_ARTICLE_KEY`, `ITEM_OUT_OF_AGE_WINDOW`, `VERIFICATION_NOTE_REQUIRED` | Caller payload invalid; fix input, do not blindly retry. |
| `401` | `AUTHENTICATION_REQUIRED`, `AUTHENTICATION_FAILED`, `ADMIN_AUTHENTICATION_FAILED`, `INVALID_REQUEST_TIMESTAMP`, `EXPIRED_REQUEST_TIMESTAMP` | Missing/wrong bearer secret, wrong scope, or clock skew > 300s. |
| `403` | `REAL_CONTENT_DISABLED`, `OPERATING_WINDOW_NOT_STARTED`, `OPERATING_PUBLISH_WINDOW_EXPIRED`, `UNAUTHORIZED_SYNTHETIC_FIXTURE`, `PROTECTED_MESSAGE_ID`, `QA_CLEANUP_NOT_ALLOWED` | Policy, manifest, operating-window, or protected-ID gate closed. |
| `409` | `MUTATION_IN_PROGRESS`, `SAME_OWNER_REACQUISITION_REJECTED`, `UNRESOLVED_OPERATION_BLOCKS_MUTATION`, `REQUEST_ID_ROUTE_MISMATCH`, `REQUEST_ID_PAYLOAD_MISMATCH`, `RECONCILIATION_BLOCKED_ACTIVE_EXECUTION`, `RECONCILIATION_PRECONDITION_FAILED`, `STALE_OPERATION_REJECTED` | Single-writer contention, idempotency conflict, or unresolved state blocking writes. **Never blindly retry.** |
| `413` | `PAYLOAD_TOO_LARGE` | Request body exceeded `32 KiB`. |
| `429` | `RATE_LIMIT_EXCEEDED` | Per-minute limit exceeded; wait for next minute window. |
| `502` | `TELEGRAM_DELIVERY_UNCERTAIN`, `TELEGRAM_DELETE_UNCERTAIN`, `TELEGRAM_REDIRECT_REJECTED`, `TELEGRAM_RESPONSE_TOO_LARGE` | External Telegram result ambiguous. **HALT**, inspect channel, then call `POST /v1/reconcile`. |
| `503` | `INVALID_TRANSPORT_CONFIG`, `INVALID_OPERATING_CONFIG`, `COORDINATOR_AUTH_NOT_CONFIGURED`, `COORDINATOR_STORAGE_UNAVAILABLE` | Misconfigured secrets/environment or SQLite unavailability; fails closed with zero external sends. |
