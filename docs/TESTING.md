# Testing & Validation

Every automated test in TrendRelay runs locally with zero external network access, zero live Telegram sends, and zero production credentials.

---

## 1. Running the Full Test Suite

```bash
# 1. Regenerate the 4 inactive workflows from source helpers
npm run build

# 2. Run root unit, adapter, gate, workflow-structure, and security tests (26 tests)
npm test

# 3. Run standalone security & export hygiene scanner
npm run security

# 4. Install Coordinator dev dependencies (pinned Wrangler) and run all 40 Coordinator + workerd tests
npm --prefix coordinator ci
npm --prefix coordinator test

# 5. Verify generated workflows and whitespace hygiene
git diff --check
```

---

## 2. Test Suite Breakdown (`66` Public Automated Tests)

### Root Suite (`tests/*.test.js` — `26` tests)
| Test File | Coverage |
| --- | --- |
| `tests/techmeme-adapter.test.js` | Structured RSS & XML normalization, canonical `post_id` extraction + deterministic URL fallback, GUID/permalink consistency, verbatim title preservation, reliable `<B><A href>` extraction vs. Layout B fallback, unsafe XML (`DOCTYPE`/`ENTITY`/`xml-stylesheet`) rejection, size caps, timestamp validation, dedup/limits, fail-closed gates, TTL-only retention, generated `WF-01`/`WF-03` graph validation |
| `tests/candidate-batching.test.js` | `WF-01` `Normalize Filter Prepare Batch` forwarding up to `25` candidates without pre-dedup 3-item truncation; `Validate Coordinator Response` sanitized operational visibility fields |
| `tests/message-format.test.js` | Readable `Asia/Tehran` timestamp formatting without milliseconds (including UTC+03:30 rollover), conservative publisher extraction vs. Techmeme fallback, HTML escaping |
| `tests/operating-window-gate.test.js` | Unconditional fail-closed `operating_window` enforcement (rejects missing/disabled/bypassed windows, non-UTC offsets, `< 24h` retention drain, invalid budgets, pre-start and post-cutoff timestamps) inside both helper functions and sandboxed generated `WF-01`/`WF-03` code |
| `tests/source-gate.test.js` | Scoped limited-use gate permitting bounded operation while keeping `techmeme_redistribution_approved: false` |
| `tests/workflow-structure.test.js` | Zero direct Telegram or Data Table mutation nodes across `WF-01`/`WF-03`/`WF-04`, `retryOnFail: false`, `followRedirects: false`, zero embedded credentials, disabled `WF-02` alert, `WF-02` `Sanitized Alert` 1-hour throttling & error-sanitization behavior, `WF-01` `Synthetic Preview` sandbox execution without `URL`/`require` globals, and sanitized validator error handling |
| `tests/security-and-urls.test.js` | Strict HTTP(S) URL canonicalization (`utm_*`/`fbclid` stripping while preserving signed query values), delivery confirmation validation, repository secret scan + synthetic token detection |

### Coordinator Suite (`coordinator/tests/*.test.js` — `40` tests)
| Test File | Coverage |
| --- | --- |
| `coordinator/tests/candidate-scanning.test.js` | All 10 candidate-scanning scenarios: 3 leading duplicates followed by 3 unseen items, all-duplicate batch, mixed `post_id`/`article_key` duplicates, intra-batch duplicates, `> 3` accepted up to `25` (`> 25` rejected), single remaining daily slot, exhausted daily budget, uncertain delivery mid-scan halting immediately, concurrent contention during scanning, and operating-window deadline enforcement |
| `coordinator/tests/engine-acceptance.test.js` | 16 end-to-end engine acceptance suites covering simultaneous duplicate races, equivalent article URLs, daily budget boundary, publisher vs. retention serialization, same-owner reacquisition rejection, lease-expiry fail-closed protection, stale ack rejection, pre-send and post-send interruptions, malformed/wrong-chat acks, confirmation persist failure, storage failure, SQLite reopen recovery, protected message IDs, auth/timestamp skew, idempotency replay/mismatch, and UTC midnight budget rollover |
| `coordinator/tests/hardening.test.js` | Distinct `COORDINATOR_ADMIN_API_KEY` enforcement, in-process active I/O reconciliation block, strict reconciliation preconditions & `reconciliation_audit`, `UNIQUE(telegram_message_id)`, generation bump, relabeled-real-as-synthetic rejection, end-to-end Telegram body timeout, redirect rejection, `64 KiB` response cap, official endpoint restriction, and cross-route `request_id` rejection |
| `coordinator/tests/cloud-mock-transport.test.js` | Strict manifest enforcement + live local Cloudflare `workerd` boot in `cloud_qa_mock` mode with **zero `TELEGRAM_BOT_TOKEN`**, durable send/delete counters, contention, and scoped QA cleanup |
| `coordinator/tests/workerd-runtime.test.js` | Full local Cloudflare `workerd` + SQLite Durable Object runtime test with loopback mock Telegram server, overlapping requests, uncertain delivery halt, Worker shutdown + cold restart from persistent disk, and admin reconciliation recovery |
| `coordinator/tests/transport-isolation.test.js` | `production_telegram` hard-blocking `/v1/qa/cleanup`, manifest-scoped synthetic cleanup with explicit-null erasure, and protected ID refusal |
| `coordinator/tests/smoke-fixture-manifest.test.js` | Exact 3-item smoke manifest (`p921`–`p923`) Layout A/B validation and mutation rejection |
| `coordinator/tests/takedown-format.test.js` | Coordinator formatter output + audited `POST /v1/admin/takedown` with Telegram-first deletion, explicit-null erasure, protected ID guard, and `reconciliation_audit` persistence |
| `coordinator/tests/operating-window.test.js` | Server-side UTC publish-window enforcement (`OPERATING_WINDOW_NOT_STARTED`, `OPERATING_PUBLISH_WINDOW_EXPIRED`) while keeping `STRICT_SYNTHETIC_MANIFEST` active |

---

## 3. Sanitized Historical Validation Summary

During engineering validation of the source architecture prior to creating this public distribution:
- **Overlapping HTTPS Concurrency:** Five simultaneous live HTTPS requests targeting the same manifest fixture against a deployed Cloudflare Free Plan Durable Object produced `1` `200 OK` (`send_delta = 1`) and `4/4` contenders rejected with `409`.
- **Observed Cloudflare Free Plan CPU Headroom:** Across 138 historical invocations in a 24-hour Cloudflare Dashboard window, Worker active CPU P99 was **`4.7 ms`** against the `10 ms` Free Plan CPU limit (`53%` headroom) with `0.0%` error rate; post-fix `wrangler tail` samples measured `2–4 ms` active CPU per request. *(Observed historical metrics are not an unbounded performance SLA for arbitrary payloads or traffic.)*
- **Candidate-Starvation Fix Verification:** In a controlled multi-cycle validation against a 15-item rolling RSS feed, the bounded candidate scanner (`25 -> max 3`) skipped 4, 7, and 10 leading duplicates across consecutive cycles, published 3 unseen items per cycle, and produced `0` duplicate posts and `0` error incidents.
- **Historical vs. Public Test Count:** The private development repository held `116` tests at the source checkpoint (including historical pre-pivot source tests not shipped here); this curated public repository runs **`66/66` verified tests** (`26` root + `40` Coordinator) covering 100% of the distributed code and workflows.
