# Concurrency Control & Single-Writer Model

TrendRelay enforces **strict single-writer exclusion** across all publication, retention, smoke-test, and administrative mutation paths.

---

## 1. Why Workflow-Only Concurrency Fails

Attempting to enforce single-writer safety inside n8n alone fails across four distinct race surfaces:

1. **Overlapping manual and scheduled runs:** Production concurrency caps in n8n Cloud do not serialize manual executions, partial-node executions, or independent workflows (`WF-01` vs. `WF-03` vs. `WF-04`).
2. **Non-atomic read-then-write tables:** Two overlapping runs can read an empty or stale Data Table snapshot simultaneously, decide the same RSS item is unpublished, and both call Telegram `sendMessage`.
3. **Daily budget races:** Two concurrent runs reading `used = 29` against a 30/day cap can both reserve slots and publish `31` messages.
4. **Publisher vs. maintenance races:** A retention sweep deleting an expired row can race a concurrent publisher updating or reading the same ledger.

---

## 2. Authoritative Single-Writer Design

Every mutating request routes to **one named SQLite-backed Cloudflare Durable Object** (`TrendRelayCoordinator`):

- **Single Durable Object instance per channel:** `env.COORDINATOR.idFromName(LIVE_COORDINATOR_NAME)` ensures all HTTPS requests for the live channel converge on one isolated SQLite database.
- **Synchronous SQLite transactions (`ctx.storage.transactionSync()`):** Checking rate limits, beginning idempotent request tracking, checking unresolved rows, and acquiring the singleton `mutation_guard` row (`singleton_id = 1`) happen atomically in one transaction.
- **No SQLite transaction across network I/O:** The transaction commits `send_in_progress` + `external_io_dispatched = 1` *before* `await this.telegram.sendMessage()`, and opens a fresh transaction *after* receiving the acknowledgement.

---

## 3. Hardened Concurrency Invariants

Because Cloudflare Durable Objects can interleave incoming `fetch()` requests while an earlier request is suspended on `await fetch('https://api.telegram.org/...')`, TrendRelay enforces five explicit concurrency defenses in [`coordinator/src/state-machine.js`](../coordinator/src/state-machine.js):

1. **No same-owner reacquisition:** If `guard.owner_id === ownerId` while `guard.active_operation_id` is set, acquisition fails immediately (`409 SAME_OWNER_REACQUISITION_REJECTED`). A caller cannot overwrite or steal its own in-flight lock.
2. **No automatic unlock on lease expiry:** Even if `guard.expires_at <= nowMs`, acquiring the guard fails closed (`409 UNRESOLVED_OPERATION_BLOCKS_MUTATION`) whenever `active_operation_id` is non-null, `external_io_dispatched === 1`, or any row remains in an unresolved state. SQLite fencing tokens cannot cancel an HTTP request already sent to Telegram; therefore lease expiry never authorizes a second writer.
3. **Authoritative server clock:** Ownership checks always read `this.clock.now()` inside the Durable Object—never caller-supplied timestamps or tokens.
4. **Monotonic generation fencing:** Every guard acquisition and every reconciliation release increments `mutation_guard.generation`. Every state transition verifies `WHERE id = ? AND state = ? AND operation_id = ? AND generation = ?` and requires `changes === 1` (`409 STALE_OPERATION_REJECTED` otherwise).
5. **In-process active I/O guard (`_activeExternalOpId`):** While `sendMessage` or `deleteMessage` is actively executing in the isolate, `POST /v1/reconcile` is rejected immediately (`409 RECONCILIATION_BLOCKED_ACTIVE_EXECUTION`) so an administrator cannot unlock the guard out from under a live network call.

---

## 4. Contention & Race Matrix

| Scenario | Behavior | HTTP Status / Code |
| --- | --- | --- |
| Simultaneous `WF-01` runs for the same post | Winner reserves & sends once; contender rejected with zero Telegram calls; subsequent run skips via `DUPLICATE_POST_ID` | Contender `409 MUTATION_IN_PROGRESS`; next run `200` (`skipped`) |
| Same owner retries while first request is in flight | Rejected without invalidating first operation | `409 SAME_OWNER_REACQUISITION_REJECTED` |
| `WF-01` overlaps with `WF-03` retention | Second caller rejected while first holds `mutation_guard` | `409 MUTATION_IN_PROGRESS` |
| Exact replay of completed `request_id` + same body | Returns cached response; zero DB mutations or Telegram sends | `200 OK` (idempotent replay) |
| Reuse of `request_id` with modified body or different route | Rejected fail closed | `409 REQUEST_ID_PAYLOAD_MISMATCH` / `REQUEST_ID_ROUTE_MISMATCH` |
| Lease expires while Telegram call is unresolved | Second writer blocked; row stays guarded until admin reconciliation | `409 UNRESOLVED_OPERATION_BLOCKS_MUTATION` |
| Duplicate `article_key` across different `post_id`s | Second item skipped via `UNIQUE(article_key)` inside SQLite transaction | `200 OK` (`DUPLICATE_ARTICLE_KEY`) |
