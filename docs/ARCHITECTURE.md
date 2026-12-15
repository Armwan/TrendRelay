# System Architecture

TrendRelay separates **stateless workflow orchestration** from **authoritative transactional mutation ownership**. Every component has a single, verifiable responsibility.

![TrendRelay System Architecture](../assets/diagrams/system-architecture.svg)

---

## 1. Architectural Layers

### Layer 1 — Source Acquisition
- Reads an official RSS 2.0 endpoint (`https://www.techmeme.com/feed.xml`) using n8n's native `n8n-nodes-base.rssFeedRead` node with TLS verification enabled (`ignoreSSL: false`) and automatic retries disabled (`retryOnFail: false`).
- Performs no web scraping, no external redirect following, no full-article downloading, and no AI rewriting or translation.
- Uses local synthetic fixtures (`tests/fixtures/` and `coordinator/src/synthetic-manifest.js`) for all automated tests and smoke tests.

### Layer 2 — Workflow Orchestration (n8n)
- Responsible for scheduling, pre-flight policy gates, RSS fetching, item normalization, and sanitized incident logging.
- Holds **only** the routine `COORDINATOR_API_KEY` bearer credential via n8n HTTP Header Auth.
- Contains **zero** direct Telegram Bot API send/delete nodes in routine workflows (`WF-01`, `WF-03`, `WF-04`) and **zero** direct writes to a competing publication database.
- Enforces `retryOnFail: false` on every Coordinator HTTP call so ambiguous network failures are never blindly retried.

### Layer 3 — Authoritative Mutation Boundary (Cloudflare Worker + SQLite Durable Object)
- **Worker Entry Point (`coordinator/src/worker.js`):** Authenticates requests in constant time, enforces routine vs. administrative scopes, checks ±300s timestamp skew, streams and bounds JSON bodies to `32 KiB` (`MAX_BODY_BYTES`), computes SHA-256 payload hashes, and routes all traffic to a single named `TrendRelayCoordinator` Durable Object instance (`LIVE_COORDINATOR_NAME` in `production_telegram` mode; `COORDINATOR_NAME` in mock/QA modes).
- **Durable Object (`coordinator/src/durable-object.js`):** Parses fail-closed bindings, enforces bounded UTC operating windows when `ALLOW_REAL_CONTENT="true"`, runs schema migrations inside `ctx.blockConcurrencyWhile()`, delegates to `CoordinatorEngine`, and emits sanitized `publish_cycle` telemetry logs.
- **Validation & Formatting (`coordinator/src/validation.js`):** Independently re-validates Techmeme permalinks, canonical `post_id`, timestamps, 24h age windows, bounded candidate limits (`<= 25`), `article_key` normalization, strict synthetic manifests, and HTML-escaped Telegram payloads.
- **State Machine (`coordinator/src/state-machine.js`):** Owns the singleton `mutation_guard`, monotonic `generation` fencing, scoped idempotency, bounded candidate scanning (`25 -> max 3 published`), daily UTC budgets, retention TTL sweeps, administrative reconciliation, and audited takedowns.

### Layer 4 — External Delivery (`coordinator/src/telegram-transport.js`)
- Communicates exclusively with `https://api.telegram.org` (mock loopback URLs are allowed only when `ALLOW_MOCK_TELEGRAM_TRANSPORT="true"` in isolated tests).
- Binds `ALLOWED_CHAT_ID` server-side so callers cannot redirect posts to arbitrary chats.
- Uses an end-to-end `AbortController` timeout (`10s` default) covering connection, headers, body streaming (`<= 64 KiB`), and JSON parsing, with `redirect: 'manual'` to prevent bot-token leakage over HTTP redirects.

---

## 2. Embedded SQLite Schema (`coordinator/src/storage.js`)

The Durable Object maintains a versioned SQLite schema migrated automatically via `migrateSchema()`:

| Migration | Tables / Indexes | Purpose |
| --- | --- | --- |
| **v1** | `schema_migrations` | Tracks applied schema versions and UTC timestamps |
| **v1** | `mutation_guard` | Singleton row (`CHECK (singleton_id = 1)`) holding `active_operation_id`, `owner_id`, `operation_type`, monotonic `generation`, `started_at`, `expires_at`, `external_io_dispatched`, and `unresolved_reason` |
| **v1** | `publications` | Durable publication ledger: `id`, `post_id TEXT UNIQUE`, `article_key TEXT UNIQUE`, `reserved_at`, `utc_day`, `state`, `operation_id`, `generation`, `telegram_message_id`, `publication_timestamp`, `updated_at` (indexed on `utc_day` and `state`) |
| **v1** | `idempotency_requests` | Durable request deduplication: `request_id PRIMARY KEY`, `route_scope`, `payload_hash`, `status`, `http_status`, `response_json`, `created_at`, `expires_at` |
| **v1** | `rate_limits` | Fixed-window per-minute request counter (`window_minute PRIMARY KEY`, `request_count`) |
| **v2** | `idx_publications_telegram_message_id` | Partial `UNIQUE` index on `telegram_message_id WHERE telegram_message_id IS NOT NULL` preventing two rows from binding to the same Telegram message |
| **v2** | `reconciliation_audit` | Immutable administrative audit log for `/v1/reconcile`, `/v1/admin/delete-synthetic-qa`, and `/v1/admin/takedown` |
| **v3** | `cloud_mock_metrics` | Singleton counter table (`send_count`, `delete_count`, `next_message_id`) used only by `TRANSPORT_MODE="cloud_qa_mock"` |

---

## 3. Repository Layout

```text
TrendRelay/
├── .github/workflows/ci.yml   # Reproducible CI: build, root tests, coordinator + workerd tests, security, diff
├── assets/                    # Original SVGs (branding, architecture, starvation case study, synthetic outputs)
├── config/                    # Fail-closed workflow config & n8n Data Table schemas
├── coordinator/               # Cloudflare Worker + SQLite Durable Object package + 40 tests
├── docs/                      # Complete engineering documentation & ADRs
├── examples/                  # Sanitized synthetic API request/response payloads
├── scripts/                   # Shared adapter, URL utils, formatter, maintenance, workflow generator, scanner
├── tests/                     # Root unit, gate, workflow-structure, and security tests (24 tests)
└── workflows/                 # Generated, inactive, importable n8n workflow JSONs (WF-01..WF-04)
```
