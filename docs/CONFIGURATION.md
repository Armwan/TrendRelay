# Configuration Reference

TrendRelay enforces fail-closed configuration at both the n8n workflow layer and the Cloudflare Coordinator layer. Every authorization flag, schedule, and operating window ships **disabled** by default.

---

## 1. Workflow Configuration (`config/techmeme.example.json`)

Used as the template embedded in `WF-01` (`Source Configuration`) and `WF-03` (`Maintenance Configuration`).

| Key | Default | Description |
| --- | --- | --- |
| `source_type` | `"techmeme_rss"` | Required source identifier; validated by `techmemeAccessGate()` |
| `feed_url` | `"https://www.techmeme.com/feed.xml"` | Official RSS endpoint; non-official URLs fail closed (`INVALID_TECHMEME_CONFIG`) |
| `original_english_titles` | `true` | Preserves feed headlines verbatim (no rewriting or translation) |
| `target_poll_interval_minutes` | `15` | Target automated polling cadence once scheduled |
| `filters.max_age_hours` | `24` | Maximum eligible item age in hours |
| `publishing.max_posts_per_cycle` | `3` | Maximum new Telegram posts per execution cycle (Coordinator hard cap `<= 3`) |
| `publishing.max_posts_per_day` | `30` | Maximum UTC daily publication slots (Coordinator hard cap `<= 30`) |
| `publishing.max_candidates_per_request` | `25` | Maximum normalized candidates sent to Coordinator for deduplication scanning (`1..25` item count; distinct from the `32 KiB` serialized JSON body limit) |
| `ai_processing` / `translation` | `false` / `false` | Explicitly disabled by design |
| `mode` | `"synthetic"` | `"synthetic"` runs offline preview in `WF-01`; `"production"` enforces all gates |
| `techmeme_access_approved` | `false` | Operator attestation for bounded RSS access |
| `techmeme_redistribution_approved` | `false` | Set `true` **only** with documented source redistribution permission |
| `techmeme_limited_use_approved` | `false` | Optional narrowly scoped operator attestation for bounded personal/private non-commercial use when `techmeme_redistribution_approved` remains `false` |
| `deletion_process_verified` | `false` | Must be `true` after verifying TTL retention + takedown behavior |
| `single_writer_verified` | `false` | Must be `true` after verifying Coordinator concurrency & credential isolation |
| `quota_verified` | `false` | Must be `true` after verifying n8n + Cloudflare execution budget fit |
| `telegram_verified` | `false` | Must be `true` after completing `WF-04` synthetic delivery verification |
| `coordinator_url` | `"https://YOUR_COORDINATOR_URL"` | HTTPS origin of your deployed Cloudflare Worker |
| `coordinator_timeout_ms` | `15000` | n8n HTTP Request timeout in milliseconds |
| `channel_id` | `"YOUR_TELEGRAM_CHAT_ID"` | Private Telegram channel ID (`/^-100[0-9]+$/`) |
| `operating_window.enabled` | `false` | Unconditionally required to be `true` for production/maintenance gates |
| `operating_window.start_at_utc` | `null` | UTC ISO-8601 (`...Z`) window start |
| `operating_window.publish_end_at_utc` | `null` | UTC ISO-8601 (`...Z`) publication cutoff (`WF-01` fails closed at/after this time) |
| `operating_window.maintenance_end_at_utc` | `null` | UTC ISO-8601 (`...Z`) retention cutoff; must be **`>= 24 hours`** after `publish_end_at_utc` |
| `operating_window.configured_budget_executions` | `745` | Positive integer documenting planned execution budget (informational/validated; does not meter external n8n account quota) |
| `operating_window.safety_margin_percent` | `10` | Budget safety margin percentage (`0 <= x < 100`) |

---

## 2. Coordinator Bindings (`coordinator/wrangler.example.toml`)

Copy `coordinator/wrangler.example.toml` to gitignored `coordinator/wrangler.toml` before deploying. Replace `name = "your-trendrelay-coordinator"` with your own unique Worker name and verify your target Cloudflare account with `npx wrangler whoami` before running `npx wrangler deploy` so you never overwrite an existing Worker.

| Variable | Default in Example | Purpose |
| --- | --- | --- |
| `COORDINATOR_NAME` | `"trendrelay-qa-ledger"` | Named DO instance used in non-production (`cloud_qa_mock` / `local_loopback_mock`) modes |
| `LIVE_COORDINATOR_NAME` | `"trendrelay-live-ledger"` | Isolated named DO instance used in `production_telegram` mode |
| `TRANSPORT_MODE` | `"production_telegram"` | One of `production_telegram`, `cloud_qa_mock`, or `local_loopback_mock` (fails closed `503` otherwise) |
| `STRICT_SYNTHETIC_MANIFEST` | `"true"` | Enforces `coordinator/src/synthetic-manifest.js` unconditionally on `synthetic: true` requests |
| `ALLOWED_CHAT_ID` | `"YOUR_TELEGRAM_CHAT_ID"` | Non-overridable Telegram channel destination (`-100xxxxxxxxxx`) |
| `PROTECTED_MESSAGE_IDS` | `""` | Comma-separated Telegram message IDs permanently protected from deletion or reconciliation binding |
| `ALLOW_REAL_CONTENT` | `"false"` | Master server-side switch for `synthetic: false` publishing |
| `OPERATING_MODE` | `""` | Required when `ALLOW_REAL_CONTENT="true"`: `"personal_private_non_commercial"` or `"approved_redistribution"` |
| `OPERATING_START_AT_UTC` | `""` | Server-enforced UTC ISO-8601 (`...Z`) start time for real-content publishing |
| `OPERATING_PUBLISH_END_AT_UTC` | `""` | Server-enforced UTC ISO-8601 (`...Z`) publish cutoff (`403 OPERATING_PUBLISH_WINDOW_EXPIRED`) |
| `OPERATING_MAINTENANCE_END_AT_UTC` | `""` | Server-enforced UTC ISO-8601 (`...Z`) drain deadline (`>= 24h` after publish cutoff) |
| `MAX_POSTS_PER_CYCLE` | `"3"` | Clamped `1..3` |
| `MAX_CANDIDATES_PER_REQUEST` | `"25"` | Clamped `maxPostsPerCycle..25` (item-count cap only; serialized request bodies remain capped at `32 KiB` / `413 PAYLOAD_TOO_LARGE` and subject to Worker CPU limits) |
| `MAX_POSTS_PER_DAY` | `"30"` | Clamped `1..30` |
| `MAX_NEWS_AGE_HOURS` | `"24"` | Minimum `1` |
| `RETENTION_TTL_HOURS` | `"24"` | Minimum `0` |
| `RATE_LIMIT_PER_MINUTE` | `"60"` | Per-minute fixed-window request limit |
| `TELEGRAM_TIMEOUT_MS` | `"10000"` | Clamped `50..30000` ms |
| `TELEGRAM_API_BASE` | `"https://api.telegram.org"` | Must remain official URL unless `ALLOW_MOCK_TELEGRAM_TRANSPORT="true"` in local tests |
| `ALLOW_MOCK_TELEGRAM_TRANSPORT` | `"false"` | Must remain `"false"` in `production_telegram` mode (`503` otherwise) |

---

## 3. Worker Secrets (`npx wrangler secret put`)

| Secret | Required In | Notes |
| --- | --- | --- |
| `COORDINATOR_API_KEY` | All modes | Routine bearer secret (`>= 32` random chars); stored in n8n HTTP Header Auth |
| `COORDINATOR_ADMIN_API_KEY` | All modes | Distinct administrative bearer secret (`>= 32` random chars); never placed in routine n8n workflows |
| `TELEGRAM_BOT_TOKEN` | `production_telegram` | Telegram BotFather token; not required in `cloud_qa_mock` mode |

---

## 4. Timestamp Display Note

The current message formatter (`scripts/format-message.js` and `coordinator/src/validation.js`) formats displayed publication dates in `Asia/Tehran` (`IRST`, UTC+03:30) without milliseconds (e.g., `15 Dec 2026, 10:15 IRST (Asia/Tehran)`), while all internal storage, daily budgets, rate limits, and operating-window cutoffs operate strictly in **UTC**. Configurable display timezone formatting is tracked on [`ROADMAP.md`](../ROADMAP.md).
