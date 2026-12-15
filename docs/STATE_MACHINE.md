# Publication State Machine & Recovery

Every publication record in the Coordinator's SQLite `publications` table moves through a strict finite state machine defined in [`coordinator/src/state-machine.js`](../coordinator/src/state-machine.js).

```mermaid
stateDiagram-v2
  [*] --> reserved : Atomic SQLite reservation
  reserved --> send_in_progress : Mark external_io_dispatched=1
  reserved --> reconciliation_required : Pre-send interruption

  send_in_progress --> published : Valid Telegram sendMessage ack
  send_in_progress --> uncertain_delivery : Timeout / HTTP error / invalid ack
  send_in_progress --> reconciliation_required : Confirmation persist failure

  published --> deletion_in_progress : TTL retention or admin takedown
  deletion_in_progress --> retired : Valid deleteMessage ack + null erasure
  deletion_in_progress --> reconciliation_required : Delete error or persist failure

  uncertain_delivery --> published : Admin /v1/reconcile (confirmed delivered)
  uncertain_delivery --> retired : Admin /v1/reconcile (confirmed absent)
  uncertain_delivery --> reconciliation_required : Escalate

  reconciliation_required --> published : Admin /v1/reconcile (verified msg_id)
  reconciliation_required --> retired : Admin /v1/reconcile (null erasure)

  retired --> [*]
```

---

## 1. State Definitions

| State | Meaning | Blocks New Mutations? | Source Fields Present? |
| --- | --- | --- | --- |
| `reserved` | Atomic SQLite reservation created before Telegram I/O (`post_id`, `article_key`, `utc_day`, `operation_id`, `generation`) | Yes (while active or if interrupted) | Yes |
| `send_in_progress` | External Telegram `sendMessage` dispatched (`mutation_guard.external_io_dispatched = 1`) | Yes | Yes |
| `published` | Valid Telegram acknowledgement (`ok: true`, positive integer `message_id`, matching `ALLOWED_CHAT_ID`) durably stored | No | Yes |
| `uncertain_delivery` | External `sendMessage` timed out, errored, redirected, or returned an invalid/mismatched acknowledgement | **Yes (fail closed)** | Yes |
| `deletion_in_progress` | External Telegram `deleteMessage` dispatched during TTL retention, synthetic QA cleanup, or audited takedown | Yes | Yes |
| `reconciliation_required` | Delete failed ambiguously, or confirmation/retirement SQLite persistence failed after external I/O | **Yes (fail closed)** | Yes |
| `retired` | Terminal state: `post_id`, `article_key`, `telegram_message_id`, and `publication_timestamp` set to `NULL`; `reserved_at` & `utc_day` kept for same-day budget accounting | No | Explicitly `NULL` |

---

## 2. Guarded Transition Invariants

Every call to `transitionPublicationTx(rowId, fromState, toState, op, extra)` enforces:
1. `(fromState, toState)` exists in `ALLOWED_TRANSITIONS`.
2. Current authoritative server clock (`clock.now()`) confirms `mutation_guard` still matches `op.operationId`, `op.ownerId`, and `op.generation` (with unexpired lease required for normal progress; unresolved error transitions are always permitted for the active owner so uncertain state is never dropped).
3. SQL `UPDATE` matches `WHERE id = ? AND state = ? AND operation_id = ? AND generation = ?` and checks `res.changes === 1`. If `changes !== 1`, `409 STALE_OPERATION_REJECTED` aborts the transaction.
4. No SQLite transaction is ever held open across `await this.telegram.sendMessage(...)` or `await this.telegram.deleteMessage(...)`.

---

## 3. Why Uncertain Delivery Cannot Be Auto-Retried

When an HTTPS request to `api.telegram.org/bot.../sendMessage` times out or drops mid-response, two mutually exclusive real-world outcomes are indistinguishable to the caller:
- Telegram never received the request (message not posted), or
- Telegram posted the message to the channel, and the response packet was lost in transit.

Blindly retrying risks posting a duplicate message. Blindly deleting the reservation row causes the next scheduled cycle to repost it. TrendRelay therefore:
1. Keeps the row in `uncertain_delivery` (or `reconciliation_required`) with `post_id` and `article_key` still occupied.
2. Marks `mutation_guard.unresolved_reason` and refuses all subsequent `/v1/publish` and `/v1/retention/run` calls (`409 UNRESOLVED_OPERATION_BLOCKS_MUTATION`).
3. Preserves the failed `idempotency_requests` entry as `unresolved` (never evicted by TTL).

---

## 4. Operator Reconciliation Procedure

1. Query `GET /v1/status` with `COORDINATOR_API_KEY` to confirm `unresolved_count > 0` and inspect `mutation_guard.unresolved_reason`.
2. Inspect the target Telegram channel directly to verify whether the message actually appeared:
   - **If the message IS visible in Telegram:** note its exact integer `message_id`, then call `POST /v1/reconcile` with `COORDINATOR_ADMIN_API_KEY`, `target_state: "published"`, `telegram_message_id: "<id>"`, and a `verification_note` (`>= 12` chars).
   - **If the message is NOT in Telegram:** call `POST /v1/reconcile` with `COORDINATOR_ADMIN_API_KEY`, `target_state: "retired"`, `telegram_message_id: null`, and a `verification_note`.
   - **If `expected_state` is `send_in_progress` or `deletion_in_progress`** (e.g., after an isolate crash): wait until you confirm the interrupted execution has stopped, and include `operator_confirmed_process_halted: true`.
3. When `remaining_unresolved` reaches `0`, the Coordinator writes an immutable `reconciliation_audit` record, clears only the reconciled operation's unresolved idempotency entry, bumps `mutation_guard.generation`, and unlocks routine mutations.
