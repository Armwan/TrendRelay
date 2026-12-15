# Changelog

All notable changes to the public TrendRelay distribution are documented in this file.

## [0.9.0-beta.1] — 2026-12-15

Initial public engineering beta release of the curated, standalone TrendRelay distribution.

### Core Architecture & Coordinator
- Implemented Cloudflare Worker + single named SQLite-backed Durable Object (`TrendRelayCoordinator`) with versioned SQLite migrations (`v1`–`v3`) and zero runtime npm dependencies.
- Enforced single-writer mutation serialization (`mutation_guard` singleton with monotonic `generation` fencing, rejection of same-owner reacquisition, no automatic unlock on lease expiry, and in-process active I/O reconciliation blocking).
- Implemented scoped request idempotency (`request_id + route_scope + sha256(payload)`), constant-time Bearer authentication separating `COORDINATOR_API_KEY` from `COORDINATOR_ADMIN_API_KEY`, `±300s` timestamp skew enforcement, and `32 KiB` streaming body caps.
- Implemented persistent dual-key deduplication (`UNIQUE(post_id)` and `UNIQUE(article_key)`), UTC daily publication budgets (`MAX_POSTS_PER_DAY = 30`), and bounded candidate scanning (`MAX_CANDIDATES_PER_REQUEST = 25` → hard cap `MAX_POSTS_PER_CYCLE = 3`) eliminating top-ranked duplicate starvation.
- Hardened outbound Telegram Bot API transport with fixed `ALLOWED_CHAT_ID`, official endpoint restriction, `redirect: 'manual'`, end-to-end `AbortController` timeout, `64 KiB` response cap, `PROTECTED_MESSAGE_IDS`, and zero automatic retries.
- Implemented fail-closed uncertain-delivery halting, audited administrative recovery (`POST /v1/reconcile`), 24-hour TTL retention with explicit-null source-field erasure (`POST /v1/retention/run`), and audited manual takedown (`POST /v1/admin/takedown`).
- Enforced unconditional fail-closed bounded UTC operating windows (`>= 24h` post-publish retention drain) and strict server-side synthetic fixture manifests.

### Workflows, Testing & Documentation
- Generated four sanitized, inactive, importable n8n workflows (`WF-01` News Publisher, `WF-02` Error Handler, `WF-03` Retention Maintenance, `WF-04` Synthetic Smoke Test) with zero direct Telegram credentials.
- Included **64 automated regression tests** (`24` root + `40` Coordinator including local Cloudflare `workerd` runtime and cold-restart SQLite recovery) plus an automated repository security scanner and GitHub Actions CI workflow.
- Published complete engineering documentation, Architecture Decision Records (ADRs), and original SVG architecture and workflow diagrams.
