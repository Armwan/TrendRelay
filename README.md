<p align="center">
  <img src="assets/branding/banner.svg" alt="TrendRelay — A Transactional, Concurrency-Safe RSS-to-Telegram Automation Framework" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/Armwan/TrendRelay/actions/workflows/ci.yml"><img src="https://github.com/Armwan/TrendRelay/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0EA5E9.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/status-v0.9.0--beta.1-F59E0B.svg" alt="Status: v0.9.0-beta.1" />
  <img src="https://img.shields.io/badge/node-%3E%3D22.8-339933.svg" alt="Node.js >=22.8" />
  <img src="https://img.shields.io/badge/runtime-Cloudflare%20Workers%20%2B%20SQLite%20DO-F38020.svg" alt="Cloudflare Workers + SQLite Durable Objects" />
  <img src="https://img.shields.io/badge/orchestration-n8n-EA4B71.svg" alt="n8n" />
</p>

**TrendRelay** is a transactional, concurrency-safe RSS-to-Telegram automation framework built with **n8n**, **Cloudflare Workers**, **SQLite-backed Durable Objects**, and **Node.js**.

It separates stateless workflow orchestration from authoritative mutation ownership so that scheduled publishers, manual runs, and retention maintenance jobs cannot race each other, bypass publication limits, emit duplicate Telegram posts, or blindly retry ambiguous network failures.

> **Status (`v0.9.0-beta.1`):** Engineering beta distribution. All included workflows ship **inactive**, schedules are **disabled**, and real-content publication gates **fail closed** by default. TrendRelay does **not** grant third-party content redistribution rights and does **not** guarantee exactly-once external delivery over HTTP; instead, it enforces single-writer serialization, persistent reservation before send, zero automatic retries, and fail-closed halting on uncertain acknowledgements.

---

## Table of Contents

- [Overview](#overview)
- [Key Engineering Features](#key-engineering-features)
- [System Architecture](#system-architecture)
- [Workflow Showcase](#workflow-showcase)
- [Publication Lifecycle](#publication-lifecycle)
- [State Machine](#state-machine)
- [Concurrency Control](#concurrency-control)
- [Candidate Scanning and Deduplication](#candidate-scanning-and-deduplication)
- [Quick Start](#quick-start)
- [Configuration Reference](#configuration-reference)
- [Deployment Options](#deployment-options)
- [Example Output](#example-output)
- [Testing and Validation](#testing-and-validation)
- [Security and Limitations](#security-and-limitations)
- [Documentation Index](#documentation-index)
- [Roadmap and Contributing](#roadmap-and-contributing)
- [License and Author](#license-and-author)

---

## Overview

Naive RSS-to-Telegram automations built directly inside workflow tools tend to fail under real operational conditions:

1. **Overlapping executions:** Scheduled runs, manual triggers, and retention jobs execute concurrently. Read-then-write checks against ordinary tables or workflow static data are not atomic locks and permit duplicate sends or daily-cap overruns.
2. **Uncertain external delivery:** If a Telegram `sendMessage` request times out after reaching Telegram, an automatic retry causes a duplicate post, while dropping the state without persisting a reservation causes the next cycle to repost it.
3. **Candidate starvation:** Truncating an RSS feed to the per-cycle limit (for example, top 3 items) before checking publication history allows already-published top-ranked stories to consume the entire batch and starve unseen stories farther down the feed.
4. **Credential over-exposure:** Embedding the Telegram Bot Token directly in routine automation workflows allows any misconfigured trigger, partial node execution, or duplicate workflow to publish or delete arbitrary channel messages.

TrendRelay solves these problems by making a **single named SQLite-backed Cloudflare Durable Object** (`TrendRelayCoordinator`) the sole authoritative boundary for deduplication, reservation, budgets, Telegram formatting, external delivery, retention deletion, and audited administrative recovery.

---

## Key Engineering Features

- **Strict Orchestration / Mutation Separation:** n8n handles scheduling, RSS acquisition, and normalized batch preparation using a routine bearer credential (`COORDINATOR_API_KEY`). Routine workflows hold **zero** Telegram credentials and **zero** direct Telegram or publication-table mutation nodes.
- **Single-Writer SQLite Durable Object:** A singleton `mutation_guard` row with monotonic `generation` fencing and `ctx.storage.transactionSync()` serializes all publishing, retention, and administrative operations.
- **Transactional Reservation Before External I/O:** Every candidate is atomically reserved (`reserved` → `send_in_progress`) in SQLite before any HTTPS call is dispatched to `api.telegram.org`, without holding an open SQLite transaction across network I/O.
- **Fail-Closed Uncertain Delivery:** Missing, malformed, timed-out, or mismatched-chat acknowledgements transition the row to `uncertain_delivery`, lock `mutation_guard` with an unresolved reason, and halt further writes until an operator reconciles the state via `POST /v1/reconcile`.
- **Dual-Key Active Deduplication & Retention Erasure:** Enforces `UNIQUE` constraints on both canonical `post_id` and normalized `article_key` (stripping tracking parameters such as `utm_*`, `fbclid`, `gclid`, `mc_cid`, `mc_eid` while preserving meaningful query parameters) for all active and unresolved rows (`reserved`, `send_in_progress`, `published`, `uncertain_delivery`, `reconciliation_required`). After 24-hour TTL retirement or takedown, source identifiers are explicitly erased to `NULL`, and items older than 24 hours are excluded by `MAX_NEWS_AGE_HOURS`.
- **Bounded Candidate Scanning:** Distinguishes the candidate-count ceiling (`MAX_CANDIDATES_PER_REQUEST = 25`) from the hard per-cycle publication cap (`MAX_POSTS_PER_CYCLE = 3`), preventing top-ranked duplicates from starving unseen stories. Candidate batches remain separately bounded by the `32 KiB` streaming JSON body limit (`MAX_BODY_BYTES`) and Worker CPU budget; oversized payloads fail closed with `413 PAYLOAD_TOO_LARGE`.
- **Scoped Request Idempotency:** Every mutating call is keyed by `request_id + route_scope + sha256(payload)`. Exact replays return the cached response without duplicate sends; cross-route or modified-payload reuse is rejected with `409`.
- **Least-Privilege Auth Separation:** Routine endpoints use `COORDINATOR_API_KEY`; recovery (`/v1/reconcile`), QA cleanup (`/v1/qa/cleanup`, `/v1/admin/delete-synthetic-qa`), and audited takedown (`/v1/admin/takedown`) require a distinct `COORDINATOR_ADMIN_API_KEY`.
- **Bounded Operating Windows:** Both n8n gates and the Coordinator enforce explicit UTC start, publish-cutoff, and maintenance-drain timestamps (`>= 24h` retention drain after publishing stops) with fail-closed defaults.
- **Sanitized Operational Observability:** Per-cycle responses and structured Coordinator logs emit counts, message IDs, remaining daily budget, stop reason, and fixed error codes without leaking tokens or raw upstream payloads.

---

## System Architecture

<p align="center">
  <img src="assets/diagrams/system-architecture.svg" alt="TrendRelay System Architecture" width="100%" />
</p>

```mermaid
flowchart LR
  subgraph SRC["1. Source Layer"]
    RSS["Official RSS Feed<br/>(feed.xml / RSS 2.0)"]
    FIX["Synthetic Fixtures<br/>(example.com manifest)"]
  end

  subgraph N8N["2. Orchestration Layer (n8n)"]
    WF01["WF-01 News Publisher<br/>(RSS Read + Normalize + Gate)"]
    WF03["WF-03 Retention Maintenance<br/>(Hourly TTL Trigger)"]
    WF04["WF-04 Synthetic Smoke Test<br/>(Manual QA Trigger)"]
    WF02["WF-02 Error Handler<br/>(Sanitized Incident Log)"]
  end

  subgraph CF["3. Authoritative Mutation Boundary (Cloudflare)"]
    WRK["Cloudflare Worker<br/>Auth · Replay · 32 KB Cap"]
    DO["TrendRelayCoordinator DO<br/>Single-Writer State Machine"]
    SQL[("Embedded SQLite<br/>publications · mutation_guard<br/>idempotency_requests · audit")]
  end

  subgraph TG["4. External Delivery"]
    API["Telegram Bot API<br/>(api.telegram.org · 10s timeout)"]
    CH["Private Telegram Channel<br/>(Fixed ALLOWED_CHAT_ID)"]
  end

  RSS --> WF01
  FIX --> WF04
  WF01 -- "POST /v1/publish<br/>(COORDINATOR_API_KEY)" --> WRK
  WF03 -- "POST /v1/retention/run<br/>(COORDINATOR_API_KEY)" --> WRK
  WF04 -- "POST /v1/publish synthetic:true<br/>(COORDINATOR_API_KEY)" --> WRK
  WF01 -. "on error" .-> WF02
  WF03 -. "on error" .-> WF02
  WRK --> DO
  DO <--> SQL
  DO -- "sendMessage / deleteMessage<br/>(TELEGRAM_BOT_TOKEN secret)" --> API
  API --> CH
```

For full component boundaries, SQLite schema definitions, and isolation invariants, see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

---

## Workflow Showcase

<p align="center">
  <img src="assets/diagrams/workflows-overview.svg" alt="TrendRelay Four Reusable Workflows" width="100%" />
</p>

| Workflow | Purpose | Trigger | Primary Responsibilities | Input / Output Boundary | Importable JSON | Docs |
| --- | --- | --- | --- | --- | --- | --- |
| **WF-01 — News Publisher** | Acquire, normalize, gate, and submit RSS candidates | Manual or Schedule (`disabled` default) | Production & operating-window gates, native `rssFeedRead`, URL/timestamp validation, bounded batch (`<= 25`), response validation | RSS XML in → `POST /v1/publish` → sanitized cycle metrics out | [`workflows/news-publisher.json`](workflows/news-publisher.json) | [`docs/WORKFLOWS.md#wf-01`](docs/WORKFLOWS.md#wf-01--news-publisher) |
| **WF-02 — Error Handler** | Record sanitized execution incidents | Native `errorTrigger` | 1-hour throttle, strips arbitrary upstream errors, writes sanitized row to `trendrelay_incidents`, optional disabled alert | Failed n8n execution metadata → Data Table insert | [`workflows/error-handler.json`](workflows/error-handler.json) | [`docs/WORKFLOWS.md#wf-02`](docs/WORKFLOWS.md#wf-02--error-handler) |
| **WF-03 — Retention Maintenance** | Enforce 24-hour TTL deletion and source-field erasure | Manual or Hourly Schedule (`disabled` default) | Maintenance & drain-window gate, submits bounded retention batch (`max_batch: 10`), validates retired row IDs | Schedule tick → `POST /v1/retention/run` → retired ID list | [`workflows/retention-maintenance.json`](workflows/retention-maintenance.json) | [`docs/WORKFLOWS.md#wf-03`](docs/WORKFLOWS.md#wf-03--retention-maintenance) |
| **WF-04 — Synthetic Smoke Test** | Verify end-to-end Coordinator and Telegram formatting | Manual Trigger only | Sends 3 manifest-authorized fictional demo items (`p921`–`p923`) exercising both Layout A and Layout B | Fictional fixtures → `POST /v1/publish` (`synthetic: true`) → confirmed IDs | [`workflows/telegram-smoke-test.json`](workflows/telegram-smoke-test.json) | [`docs/WORKFLOWS.md#wf-04`](docs/WORKFLOWS.md#wf-04--synthetic-smoke-test) |

All four workflow files are generated deterministically by `npm run build` (`scripts/build-workflows.js`), verified by automated tests, and checked by CI for zero embedded credentials, zero pinned data, inactive status, and disabled schedules.

---

## Publication Lifecycle

```mermaid
sequenceDiagram
  autonumber
  participant RSS as Official RSS Feed
  participant N8N as n8n WF-01
  participant DO as Coordinator DO (SQLite)
  participant TG as Telegram Bot API

  N8N->>RSS: Fetch feed.xml (native RSS Read, no retries)
  RSS-->>N8N: Rolling RSS items
  N8N->>N8N: Normalize, validate URLs/timestamps, cap at ≤25 candidates
  N8N->>DO: POST /v1/publish (Bearer routine key, timestamp, request_id, owner_id)
  DO->>DO: Verify auth, ±300s skew, operating window, idempotency, mutation_guard
  DO->>DO: Sort candidates newest-first

  loop For each candidate (stop at 3 published or daily budget exhausted)
    DO->>DO: Atomic SQLite tx: check budget, post_id, article_key
    alt Duplicate post_id or equivalent article_key
      DO->>DO: Record skipped (DUPLICATE_*), continue scanning
    else Eligible unseen candidate
      DO->>DO: Insert row (state=reserved) → update (state=send_in_progress, external_io_dispatched=1)
      DO->>TG: POST /sendMessage (fixed ALLOWED_CHAT_ID, 10s timeout, redirect:manual)
      alt Valid ack (ok=true, positive message_id, matching chat.id)
        TG-->>DO: { ok: true, result: { message_id, chat: { id } } }
        DO->>DO: Atomic SQLite tx: transition send_in_progress → published
      else Timeout, HTTP error, redirect, or malformed ack
        TG--xDO: Uncertain / failed response
        DO->>DO: Atomic SQLite tx: transition → uncertain_delivery, lock mutation_guard
        DO-->>N8N: 502 TELEGRAM_DELIVERY_UNCERTAIN (HALT — do not retry)
      end
    end
  end

  DO->>DO: Store idempotent response, release mutation_guard
  DO-->>N8N: 200 OK (operation_id, counts, telegram_message_ids, remaining_daily_budget)
```

---

## State Machine

The Coordinator enforces explicit allowed state transitions (`ALLOWED_TRANSITIONS` in [`coordinator/src/state-machine.js`](coordinator/src/state-machine.js)). Every mutation checks `row.id`, `row.state`, `row.operation_id`, and `row.generation` with an exact `changes === 1` precondition.

```mermaid
stateDiagram-v2
  [*] --> reserved : SQLite reservation
  reserved --> send_in_progress : Mark I/O dispatched
  reserved --> reconciliation_required : Pre-send crash

  send_in_progress --> published : Valid send ack
  send_in_progress --> uncertain_delivery : Timeout / bad ack
  send_in_progress --> reconciliation_required : Persist error

  published --> deletion_in_progress : TTL or takedown
  deletion_in_progress --> retired : Delete ack + NULL
  deletion_in_progress --> reconciliation_required : Delete error

  uncertain_delivery --> published : Reconcile delivered
  uncertain_delivery --> retired : Reconcile absent
  uncertain_delivery --> reconciliation_required : Escalate audit

  reconciliation_required --> published : Reconcile msg_id
  reconciliation_required --> retired : Reconcile retire

  retired --> [*] : Terminal (NULL fields)
```

- **Explicit-null erasure & deduplication scope:** Retiring a row sets `post_id = NULL`, `article_key = NULL`, `telegram_message_id = NULL`, and `publication_timestamp = NULL` while preserving `reserved_at` and `utc_day` so same-day UTC budget accounting cannot be reset by deleting posts. SQLite's `UNIQUE(post_id)` and `UNIQUE(article_key)` indexes deduplicate across active and unresolved rows; once a row's source fields are erased after the 24-hour TTL, duplicate rejection past 24 hours relies on the `MAX_NEWS_AGE_HOURS` (`24h`) age filter rather than permanent historical storage.
- **No automatic unlock on lease expiry:** If `external_io_dispatched === 1` or any row sits in an unresolved state (`reserved`, `send_in_progress`, `uncertain_delivery`, `deletion_in_progress`, `reconciliation_required`), the singleton `mutation_guard` stays closed even after `expires_at` passes until administrative reconciliation completes and bumps `generation`.

See [`docs/STATE_MACHINE.md`](docs/STATE_MACHINE.md) for full transition preconditions and recovery runbooks.

---

## Concurrency Control

Standard n8n deployments do not provide cross-entry-point single-writer exclusion:
- n8n Cloud production concurrency caps do not serialize manual executions, error handlers, or cross-workflow contention between a publisher (`WF-01`) and retention job (`WF-03`).
- Reading a Data Table and then inserting a row is a non-atomic check-then-act window vulnerable to duplicate sends.
- Workflow static data is not a transactional lock primitive.

TrendRelay resolves this by routing **all** publication, retention, smoke-test, and administrative mutations through a single named Cloudflare Durable Object backed by SQLite:
- Every mutating request must acquire the singleton `mutation_guard` row (`singleton_id = 1`) inside `ctx.storage.transactionSync()`.
- Same-owner reacquisition while an operation is active is rejected (`409 SAME_OWNER_REACQUISITION_REJECTED`), preventing an owner from invalidating its own in-flight request.
- Competing writers receive `409 MUTATION_IN_PROGRESS` or `409 UNRESOLVED_OPERATION_BLOCKS_MUTATION` with zero Telegram calls.
- Because a Durable Object processes requests concurrently across `await` boundaries, an in-process `_activeExternalOpId` guard also blocks `/v1/reconcile` while an external Telegram call is actively executing inside the isolate (`409 RECONCILIATION_BLOCKED_ACTIVE_EXECUTION`).

See [`docs/CONCURRENCY.md`](docs/CONCURRENCY.md) for the complete concurrency proof and test matrix.

---

## Candidate Scanning and Deduplication

<p align="center">
  <img src="assets/diagrams/candidate-starvation-fix.svg" alt="Candidate Starvation Fix — Before and After" width="100%" />
</p>

An operational defect discovered during live pilot validation demonstrated why truncation and deduplication must never be inverted:

- **Before (Starvation Defect):** `WF-01` sliced normalized RSS items to `.slice(0, max_posts_per_cycle)` (`3`) before calling the Coordinator, and the Coordinator rejected batches larger than `3`. Whenever the top three items in a rolling 15-item RSS feed were already published, every scheduled cycle returned `HTTP 200 OK` with `0` publications while starving eligible unseen stories at ranks 4–15.
- **After (Bounded Authoritative Scanning):**
  - `MAX_CANDIDATES_PER_REQUEST = 25` sets the maximum candidate item count per request. Note that this item cap is distinct from the `32 KiB` serialized JSON body limit (`MAX_BODY_BYTES`) and Worker CPU budget—not every worst-case 25-item batch with maximum-length fields or raw HTML is guaranteed to fit inside `32 KiB` or `10 ms` CPU; `WF-01` therefore sends compact normalized fields (omitting raw HTML descriptions), and oversized requests fail closed with `413 PAYLOAD_TOO_LARGE`.
  - `MAX_POSTS_PER_CYCLE = 3` remains the hard ceiling on actual Telegram deliveries per cycle.
  - `MAX_POSTS_PER_DAY = 30` remains the hard UTC daily budget across all reserved, confirmed, retired, and uncertain rows.
  - Inside the single-writer mutation guard, the Coordinator deterministically sorts candidates newest-first, checks both `post_id` and normalized `article_key` (including intra-batch duplicates), skips duplicates, continues scanning deeper into the batch, and stops immediately upon publishing `3` new items, exhausting the daily budget, or encountering an uncertain delivery.

See [`docs/ENGINEERING_DECISIONS.md#adr-005`](docs/ENGINEERING_DECISIONS.md#adr-005-bounded-candidate-scanning-before-per-cycle-publication-caps) for the full case study.

---

## Quick Start

This quick start runs the full local verification suite and deploys an isolated Coordinator for a controlled **synthetic** acceptance test without publishing real news.

### Prerequisites

- **Node.js `>= 22.8`** (uses built-in `node:test` and `node:sqlite`)
- **Cloudflare account** (Workers Free Plan supports SQLite-backed Durable Objects; verify current Cloudflare plan terms)
- **n8n** (n8n Cloud or self-hosted n8n Community Edition)
- **Private Telegram channel** and a bot granted **Post Messages** and **Delete Messages** only

### 1. Clone, Build, and Run Local Tests

```bash
git clone https://github.com/Armwan/TrendRelay.git
cd TrendRelay

# Regenerate the 4 inactive n8n workflows and run root tests + security scan
npm run build
npm test
npm run security

# Install Coordinator dev dependencies (pinned wrangler) and run all Coordinator + workerd tests
npm --prefix coordinator ci
npm --prefix coordinator test
```

### 2. Configure Your Coordinator (`wrangler.toml`)

```bash
cp coordinator/wrangler.example.toml coordinator/wrangler.toml
```

Edit `coordinator/wrangler.toml` (gitignored):
- Change `name = "your-trendrelay-coordinator"` to your own unique Worker name so you do not accidentally deploy over an existing Worker.
- Set `ALLOWED_CHAT_ID` to your own private Telegram channel ID (`-100xxxxxxxxxx`).
- Keep `ALLOW_REAL_CONTENT = "false"` and `STRICT_SYNTHETIC_MANIFEST = "true"` for initial synthetic verification.

### 3. Verify Target Cloudflare Account & Provision Worker Secrets

Generate two distinct 256-bit random secrets (never reuse the routine key as the admin key), verify your active Cloudflare account with `npx wrangler whoami`, then upload secrets and deploy:

```bash
cd coordinator
npx wrangler login
npx wrangler whoami
npx wrangler secret put COORDINATOR_API_KEY
npx wrangler secret put COORDINATOR_ADMIN_API_KEY
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler deploy
```

### 4. Import Workflows into n8n and Bind Credentials

1. In n8n, create an **HTTP Header Auth** credential (for example, `Coordinator API Auth`):
   - **Name:** `Authorization`
   - **Value:** `Bearer <YOUR_COORDINATOR_API_KEY>`
2. Import [`workflows/telegram-smoke-test.json`](workflows/telegram-smoke-test.json) (`WF-04`), [`workflows/error-handler.json`](workflows/error-handler.json) (`WF-02`), [`workflows/news-publisher.json`](workflows/news-publisher.json) (`WF-01`), and [`workflows/retention-maintenance.json`](workflows/retention-maintenance.json) (`WF-03`).
3. Replace `https://YOUR_COORDINATOR_URL` with your deployed Worker URL and bind `Coordinator API Auth` on the single HTTP Request node in `WF-01`, `WF-03`, and `WF-04`.
4. Bind `WF-02` as the Error Workflow for `WF-01` and `WF-03` after creating the `trendrelay_incidents` Data Table from [`config/data-tables.json`](config/data-tables.json).

### 5. Run a Controlled Synthetic Smoke Test

Execute `WF-04` manually once. It sends three clearly labeled fictional fixtures (`p921`, `p922`, `p923`) through your Coordinator, verifying two-button Layout A, one-button Layout B, HTML escaping, durable reservation, and duplicate suppression on a second run.

For full step-by-step instructions—including optional real-source authorization prerequisites and bounded operating-window setup—see [`docs/QUICKSTART.md`](docs/QUICKSTART.md) and [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

---

## Configuration Reference

| Setting | Location | Default (Fail-Closed) | Purpose |
| --- | --- | --- | --- |
| `feed_url` | `config/techmeme.example.json` | `https://www.techmeme.com/feed.xml` | Official RSS source URL validated by `isOfficialFeedUrl()` |
| `target_poll_interval_minutes` | `config/techmeme.example.json` | `15` | Target polling interval (schedule node ships disabled) |
| `MAX_CANDIDATES_PER_REQUEST` | `coordinator/wrangler.example.toml` | `25` | Maximum normalized candidates accepted per `/v1/publish` request |
| `MAX_POSTS_PER_CYCLE` | `coordinator/wrangler.example.toml` | `3` | Hard cap on actual Telegram publications per cycle (`1..3`) |
| `MAX_POSTS_PER_DAY` | `coordinator/wrangler.example.toml` | `30` | Hard UTC daily budget across reserved, confirmed, retired, and uncertain rows |
| `MAX_NEWS_AGE_HOURS` | `coordinator/wrangler.example.toml` | `24` | Maximum item age accepted by both adapter and Coordinator |
| `RETENTION_TTL_HOURS` | `coordinator/wrangler.example.toml` | `24` | Automatic TTL window before `WF-03` deletes Telegram messages and retires rows |
| `TELEGRAM_TIMEOUT_MS` | `coordinator/wrangler.example.toml` | `10000` | End-to-end `AbortController` timeout covering connect, headers, body, and JSON parse |
| `operating_window` / `OPERATING_*` | Both n8n config & Wrangler vars | Disabled (`false` / `""`) | Explicit UTC start, publish cutoff, and `>= 24h` maintenance drain window |
| `ALLOW_REAL_CONTENT` & source flags | Both n8n config & Wrangler vars | `false` | Separate fail-closed gates; real publishing requires both valid operating mode and source authorization |

See [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md) for every environment variable, workflow placeholder, and secret requirement.

---

## Deployment Options

| Component | Recommended Options | Operational Notes |
| --- | --- | --- |
| **Workflow Orchestration (n8n)** | **n8n Cloud** or **Self-Hosted n8n Community Edition** (Docker / VPS / local server) | n8n does **not** run inside a Cloudflare Worker. For continuous 15-minute polling (`~3,600` executions/month with hourly retention), self-hosted n8n avoids trial/tier execution caps. See [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md). |
| **Authoritative Coordinator** | **Cloudflare Workers + SQLite-backed Durable Objects** | Designed to operate within Cloudflare Workers Free Plan constraints (`10 ms` CPU limit per request, `100,000` Worker requests/day at time of design—check Cloudflare's current pricing and limits; free-tier terms are not guaranteed indefinitely). |

---

## Example Output

<p align="center">
  <img src="assets/screenshots/telegram-output-examples.svg" alt="Synthetic Telegram Output Layouts A and B" width="100%" />
</p>

- **Layout A (two buttons):** Used when a single unambiguous external article URL is reliably extracted from the primary headline (`Read Original Article` + `View on Techmeme`).
- **Layout B (one button):** Conservative fallback (`View on Techmeme` only) whenever an external article link is missing, ambiguous, unsafe, or points back to Techmeme.
- All headlines are HTML-escaped verbatim (no AI rewriting, translation, or invented engagement metrics) with `disable_web_page_preview: true`. Sample request/response payloads are provided in [`examples/`](examples/).

---

## Testing and Validation

All tests run locally with zero external network calls, zero live Telegram traffic, and zero production credentials:

| Suite | Command | Public Repo Count | Coverage |
| --- | --- | --- | --- |
| Root unit & workflow suite | `npm test` | **26 passing** | RSS normalization, URL canonicalization, HTML escaping, Asia/Tehran timestamp formatting, publisher extraction, bounded candidate batching, fail-closed operating-window and source gates, `WF-01` synthetic preview sandbox execution, `WF-02` sanitized alert 1-hour throttling, generated workflow graph validation, security scan |
| Coordinator & SQLite DO suite | `npm --prefix coordinator test` | **40 passing** | Single-writer locking, same-owner reacquisition block, lease-expiry fail-closed protection, candidate scanning (10 scenarios), dual-key dedup, daily budget caps, uncertain-delivery halting, scoped admin reconciliation + audit log, audited takedown, transport timeouts/redirects/64 KB cap, plus **local Cloudflare `workerd` runtime and restart recovery** |
| Security & hygiene check | `npm run security` | **PASS** | Secret/token regex scan, zero embedded workflow credentials, zero pinned data, inactive/disabled workflow defaults, no committed `.env` / `.dev.vars` / `wrangler.toml` |

**Total verified public automated suite: `66/66` passing tests.** *(The private development repository held 116 tests at the source checkpoint, which additionally included historical pre-pivot source and prototype harness tests excluded from this focused public distribution.)*

For detailed test methodology and sanitized historical validation findings (including observed `4.7 ms` P99 Worker CPU under the `10 ms` Free Plan limit and live multi-writer `409` contention testing), see [`docs/TESTING.md`](docs/TESTING.md).

---

## Security and Limitations

### Security Controls
- **Zero Telegram tokens in n8n:** `TELEGRAM_BOT_TOKEN` lives exclusively in Cloudflare Worker Secrets.
- **Fixed destination:** `ALLOWED_CHAT_ID` is bound server-side; request payloads cannot supply `chat_id`, raw `text`, or `reply_markup`.
- **Distinct routine vs. admin keys:** Constant-time comparison (`constantTimeEqual`), ±300s timestamp skew check, `32 KiB` streaming body limit, and strict separation between `COORDINATOR_API_KEY` and `COORDINATOR_ADMIN_API_KEY`.
- **Redirect & size protection on Telegram calls:** `redirect: 'manual'` prevents token leakage across HTTP redirects; upstream responses are capped at `64 KiB` within an end-to-end `AbortController` timeout.

### Explicit Limitations
- **No exactly-once external delivery guarantee:** HTTP delivery to Telegram can fail ambiguously after Telegram accepts a message. TrendRelay prevents blind retries by failing closed into `uncertain_delivery` and requiring explicit operator reconciliation (`/v1/reconcile`).
- **Source authorization is the operator's responsibility:** The MIT License covers TrendRelay's original code and documentation only. Public availability of an RSS feed does **not** grant third-party redistribution rights. Operators must establish their own lawful basis or source permission before enabling `ALLOW_REAL_CONTENT`.
- **Current adapter scope:** The implemented and tested source adapter targets the Techmeme RSS 2.0 format (`scripts/techmeme-adapter.js` and `coordinator/src/validation.js`). Supporting arbitrary generic RSS/Atom feeds is planned on the roadmap, not claimed as implemented today.
- **Rolling RSS retraction semantics:** Disappearance from a rolling RSS window is not proof of upstream retraction. Retention relies on 24-hour TTL deletion plus audited manual takedown (`POST /v1/admin/takedown`).
- **Manual schedule deactivation at cutoff:** Although operating-window gates fail closed automatically at `publish_end_at_utc` and `maintenance_end_at_utc`, scheduled triggers in n8n continue invoking executions until manually unpublished.

See [`docs/SECURITY_ARCHITECTURE.md`](docs/SECURITY_ARCHITECTURE.md) and [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md).

---

## Documentation Index

| Document | Focus |
| --- | --- |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Component layers, data boundaries, and embedded SQLite schema (`v1`–`v3`) |
| [`docs/QUICKSTART.md`](docs/QUICKSTART.md) | End-to-end local setup, Cloudflare deployment, and synthetic smoke test |
| [`docs/WORKFLOWS.md`](docs/WORKFLOWS.md) | Node-by-node guide for `WF-01` through `WF-04` and placeholder checklist |
| [`docs/API_REFERENCE.md`](docs/API_REFERENCE.md) | Coordinator HTTP endpoints, headers, schemas, and error codes |
| [`docs/STATE_MACHINE.md`](docs/STATE_MACHINE.md) | Publication lifecycle states, invariants, and reconciliation procedures |
| [`docs/CONCURRENCY.md`](docs/CONCURRENCY.md) | Single-writer Durable Object lock model, generation fencing, and race analysis |
| [`docs/SECURITY_ARCHITECTURE.md`](docs/SECURITY_ARCHITECTURE.md) | Trust boundaries, secret isolation, validation, and threat mitigations |
| [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md) | Full reference for n8n config JSON, Wrangler bindings, and Worker Secrets |
| [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) | Production deployment checklist, operating windows, and emergency stop |
| [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md) | Running TrendRelay with self-hosted n8n Community Edition |
| [`docs/TESTING.md`](docs/TESTING.md) | Test suites, local `workerd` testing, CI checks, and validation summary |
| [`docs/OBSERVABILITY.md`](docs/OBSERVABILITY.md) | Per-cycle visibility fields, structured `publish_cycle` logs, and `wrangler tail` |
| [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) | Diagnosing `409` locks, `502` uncertain delivery, `403` gates, and quota issues |
| [`docs/ENGINEERING_DECISIONS.md`](docs/ENGINEERING_DECISIONS.md) | Architecture Decision Records (ADR-001 through ADR-005) |
| [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md) | Explicit technical, external-delivery, source-policy, and free-tier boundaries |
| [`coordinator/README.md`](coordinator/README.md) | Coordinator package structure, scripts, and local development guide |

---

## Roadmap and Contributing

Planned enhancements include a generic tested RSS/Atom adapter interface, configurable display timezones for Telegram message timestamps, optional multi-channel Durable Object routing, and Prometheus/OpenTelemetry-compatible metrics export. See [`ROADMAP.md`](ROADMAP.md) and [`CHANGELOG.md`](CHANGELOG.md).

Contributions are welcome via issues and pull requests—please read [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`SECURITY.md`](SECURITY.md) before opening a PR.

---

## License and Author

- **License:** [MIT License](LICENSE) (covers original TrendRelay source code and documentation only; grants no rights to third-party news feeds, linked articles, trademarks, Telegram, Cloudflare, or n8n).
- **Author:** **Arman Mirzaei** — [github.com/Armwan](https://github.com/Armwan)
