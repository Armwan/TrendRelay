# Engineering Decisions (ADRs)

This document records the core architectural decisions behind TrendRelay, the alternatives evaluated, and the trade-offs accepted.

---

## ADR-001: Separate n8n Orchestration from Authoritative Mutation Ownership

- **Context:** Building RSS acquisition, deduplication, state storage, and Telegram API calls directly inside n8n workflows is simple initially, but mixes stateless scheduling with stateful single-writer mutation logic and exposes the Telegram Bot Token to every routine workflow path.
- **Decision:** Keep n8n strictly as the **stateless orchestrator** (triggers, native RSS Read, pre-flight gates, normalized batching, sanitized incident logging) and isolate all durable state, concurrency locking, message formatting, and Telegram API communication behind a dedicated Coordinator service.
- **Consequences:**
  - *Positive:* Routine n8n workflows hold zero Telegram credentials and cannot bypass deduplication, daily budgets, or protected message IDs—even under manual or partial-node execution.
  - *Negative:* Requires deploying and maintaining a lightweight Cloudflare Worker alongside n8n.

---

## ADR-002: Cloudflare Workers + Single Named SQLite-Backed Durable Object

- **Context:** Evaluated five zero-paid-service concurrency options: (A) n8n-native concurrency/Data Tables, (B) local Node.js SQLite coordinator, (C) Cloudflare Workers Free Plan + SQLite-backed Durable Objects, (D) self-hosted n8n with external PostgreSQL, and (E) distributed KV/Redis locks.
- **Decision:** Select **Cloudflare Workers + a single named SQLite-backed Durable Object** (`TrendRelayCoordinator`) using `ctx.storage.sql` and `ctx.storage.transactionSync()`.
- **Rationale:**
  - n8n-native tables lack atomic check-and-reserve transactions across manual, scheduled, and cross-workflow runs.
  - A locally hosted SQLite coordinator is unreachable from n8n Cloud without maintaining an inbound tunnel and always-on host.
  - A single named Durable Object provides HTTPS reachability, synchronous embedded SQLite ACID transactions, Worker Secret isolation for `TELEGRAM_BOT_TOKEN`, and Free Plan compatibility (`4.7 ms` observed P99 CPU vs. `10 ms` limit).
- **Consequences:**
  - *Positive:* Zero always-on server required for the mutation layer; zero runtime npm dependencies in the Worker bundle.
  - *Negative:* Subject to Cloudflare Workers Free Plan limits (e.g., `10 ms` active CPU per Worker invocation, `100,000` requests/day) which are subject to vendor plan changes.

---

## ADR-003: Fail-Closed Uncertain Delivery Instead of Automatic Retries

- **Context:** External HTTP calls to `api.telegram.org` have no distributed two-phase commit. If a request times out after Telegram accepts the message, an automatic retry produces a duplicate post.
- **Decision:** Disable automatic retries (`retryOnFail: false` in n8n; zero retries in `telegram-transport.js`), persist a reservation (`reserved` → `send_in_progress`) before dispatching external I/O, transition ambiguous outcomes to `uncertain_delivery` / `reconciliation_required`, lock `mutation_guard` even past lease expiry, and require explicit audited operator reconciliation (`POST /v1/reconcile`).
- **Consequences:**
  - *Positive:* Eliminates blind retry duplicates and prevents silent state drift after network timeouts or crashes.
  - *Negative:* Ambiguous Telegram failures pause subsequent automatic publishing until an operator inspects the channel and runs `/v1/reconcile`.

---

## ADR-004: Explicit-Null Source-Field Erasure Preserving Daily Budget Accounting

- **Context:** After 24-hour TTL deletion (or audited takedown), stored source identifiers (`post_id`, `article_key`, `telegram_message_id`, `publication_timestamp`) should be erased, yet deleting the row completely on the same UTC day would free a daily quota slot and allow exceeding `MAX_POSTS_PER_DAY`.
- **Decision:** Transition retired rows to `state = 'retired'` with all four source/delivery columns explicitly set to `NULL` while preserving `reserved_at` and `utc_day`. Purge `retired` rows only on subsequent UTC days (`utc_day < today`).
- **Consequences:**
  - *Positive:* Same-day UTC daily budgets remain conservative and tamper-resistant while stale source identifiers are erased immediately upon verified deletion.
  - *Trade-off:* Because `post_id` and `article_key` are erased to `NULL` on retirement, SQLite `UNIQUE` deduplication applies across the active retention window (and unresolved states) rather than permanently; items older than 24 hours are excluded by `MAX_NEWS_AGE_HOURS` (`24h`).

---

## ADR-005: Bounded Candidate Scanning Before Per-Cycle Publication Caps

- **Context:** During live validation, `WF-01` truncated normalized RSS candidates with `.slice(0, max_posts_per_cycle)` (`3`) prior to calling `/v1/publish`, and Coordinator validation rejected batches larger than `maxPostsPerCycle`. When the top 3 items of a 15-item rolling RSS feed had already been published, subsequent scheduled cycles returned `HTTP 200 OK` with `0` publications while starving 11 unseen eligible items at ranks 4–15.
- **Decision:** Decouple **bounded candidate scan size** (`MAX_CANDIDATES_PER_REQUEST = 25`) from **maximum actual publications per cycle** (`MAX_POSTS_PER_CYCLE = 3`). `WF-01` forwards up to `25` compact normalized candidates (without raw HTML descriptions); the Coordinator enforces `MAX_BODY_BYTES = 32 KiB` independently, sorts deterministically newest-first, skips durable and intra-batch duplicates, scans deeper into the batch, and stops immediately upon reaching `3` publications, exhausting the UTC daily budget, or hitting an uncertain delivery.
- **Consequences:**
  - *Positive:* Eliminates publication starvation without increasing the 3-post-per-cycle cap or duplicating publication state inside n8n.
  - *Negative:* Candidate count (`25`) does not guarantee that every worst-case batch with very long titles/URLs or raw HTML fits inside `32 KiB` (`413 PAYLOAD_TOO_LARGE`) or `10 ms` Free Plan CPU; callers must send compact normalized fields and monitor Worker CPU metrics.
