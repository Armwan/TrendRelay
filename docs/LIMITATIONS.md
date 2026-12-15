# Known Limitations & Operational Boundaries

TrendRelay prioritizes explicit, verifiable engineering guarantees over overstated claims. Operators must account for the following limitations before deploying.

---

## 1. External Delivery Semantics (No Exactly-Once Guarantee)

Because Telegram's Bot API does not provide transactional two-phase commit or server-side idempotency keys on `sendMessage`, **no client can guarantee mathematical exactly-once external delivery** across arbitrary network partitions. TrendRelay guarantees:
- **At-most-one automatic attempt** per reserved item (zero blind retries),
- **Single-writer serialization** across all callers, and
- **Fail-closed halting** (`uncertain_delivery` + locked `mutation_guard`) whenever a Telegram acknowledgement is missing, malformed, timed out, or mismatched, requiring explicit operator reconciliation via `POST /v1/reconcile`.

---

## 2. Source Rights & Redistribution Policy

- **Software license vs. content rights:** TrendRelay's [MIT License](../LICENSE) applies strictly to original TrendRelay code and documentation. It grants **no** permission to redistribute Techmeme content, publisher articles, headlines, or trademarks.
- **Fail-closed source gates:** Public availability of `https://www.techmeme.com/feed.xml` is **not** third-party redistribution permission. All source approval flags (`techmeme_access_approved`, `techmeme_redistribution_approved`, `techmeme_limited_use_approved`) and `ALLOW_REAL_CONTENT` ship `false` by default. Each operator is solely responsible for establishing a lawful basis or source authorization before enabling real-content publication.

---

## 3. Source Adapter Scope

- The currently implemented and tested adapter (`scripts/techmeme-adapter.js` and `coordinator/src/validation.js`) specifically targets the **Techmeme RSS 2.0** schema (canonical `https://www.techmeme.com/YYMMDD/pNN` permalinks and primary `<B><A href="...">` external headline link extraction).
- Arbitrary generic RSS/Atom feeds are **not** supported out of the box today; generalized adapter support is tracked on [`ROADMAP.md`](../ROADMAP.md).

---

## 4. Rolling RSS Retraction & Correction Limitations

- Techmeme's `feed.xml` is a short rolling window (~15 items spanning ~4–10 hours) with no public retraction or deletion API.
- Disappearance of an item from `feed.xml` is **not** proof of source deletion or retraction and is never used as a deletion trigger.
- Lifecycle control relies on **24-hour TTL automatic deletion** (`WF-03` → `POST /v1/retention/run`) plus **operator-initiated audited manual takedown** (`POST /v1/admin/takedown`).

---

## 5. Platform Quota, Free-Tier & Manual Cutoff Limits

- **n8n Cloud Trial / tier limits:** Continuous 15-minute `WF-01` polling plus hourly `WF-03` retention consumes `~3,600` executions/30 days, exceeding n8n Cloud Trial allowances (`1,000` executions). Sustained operation requires either self-hosted n8n Community Edition ([`docs/SELF_HOSTING.md`](SELF_HOSTING.md)) or an appropriate paid n8n plan.
- **Manual schedule deactivation at cutoff:** While operating-window gates fail closed automatically at `publish_end_at_utc` and `maintenance_end_at_utc`, an active n8n `Schedule Trigger` will continue invoking failed/stopped executions (consuming n8n execution slots) until manually unpublished.
- **Cloudflare Workers Free Plan limits:** Observed historical CPU performance (`4.7 ms` P99 vs. `10 ms` limit) demonstrates headroom for the tested workload, but free-tier limits and pricing are controlled by Cloudflare and are not guaranteed indefinitely.

---

## 6. Display Timezone Formatting

Displayed publication timestamps in `scripts/format-message.js` and `coordinator/src/validation.js` currently format in `Asia/Tehran` (`IRST`, UTC+03:30) without milliseconds (while all internal budgets, TTLs, and operating windows are strictly UTC). Configurable display timezone support is a planned enhancement.

---

## 7. Privileged Administrative Boundary

Removing Telegram credentials from n8n eliminates routine application bypasses. However, any operator possessing the Telegram BotFather token or Cloudflare account administrative access can still act outside the Coordinator as a break-glass administrator; operational discipline remains required for privileged secrets.
