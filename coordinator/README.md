# TrendRelay Coordinator (Cloudflare Worker + SQLite Durable Object)

This package implements TrendRelay's authoritative single-writer mutation boundary on **Cloudflare Workers** with an embedded **SQLite-backed Durable Object** (`TrendRelayCoordinator`). It has **zero runtime npm dependencies** (`wrangler` is a `devDependency` only).

---

## Architecture & Source Files

| File | Responsibility |
| --- | --- |
| [`src/worker.js`](src/worker.js) | HTTP router, routine vs. admin scope dispatch, `32 KiB` bounded body reader, SHA-256 payload hashing, Durable Object routing |
| [`src/durable-object.js`](src/durable-object.js) | `TrendRelayCoordinator` Durable Object class, config parsing, operating-window startup check, schema migration, structured `publish_cycle` logging |
| [`src/authentication.js`](src/authentication.js) | Constant-time Bearer verification (`COORDINATOR_API_KEY` vs. `COORDINATOR_ADMIN_API_KEY`), `±300s` timestamp skew check, streaming size cap |
| [`src/storage.js`](src/storage.js) | Versioned SQLite migrations (`v1`–`v3`) + dual adapter for Cloudflare DO `ctx.storage.sql` and Node.js built-in `node:sqlite` |
| [`src/state-machine.js`](src/state-machine.js) | Singleton `mutation_guard`, monotonic `generation` fencing, scoped idempotency, bounded candidate scanning (`25 -> max 3`), daily budgets, retention, reconciliation, and audited takedown |
| [`src/validation.js`](src/validation.js) | Server-side Techmeme permalink/timestamp/age/URL validation, operating-window enforcement, strict synthetic manifest check, HTML-safe Telegram formatter |
| [`src/telegram-transport.js`](src/telegram-transport.js) | Isolated Telegram Bot API transport (`ALLOWED_CHAT_ID` lock, official endpoint restriction, `redirect: 'manual'`, end-to-end `AbortController` timeout, `64 KiB` cap, `PROTECTED_MESSAGE_IDS`) |
| [`src/cloud-mock-transport.js`](src/cloud-mock-transport.js) | Zero-network deterministic QA transport (`TRANSPORT_MODE="cloud_qa_mock"`) for cloud concurrency verification without a Telegram Bot Token |
| [`src/synthetic-manifest.js`](src/synthetic-manifest.js) | Explicit server-side manifest of fictional `example.com` fixtures accepted when `STRICT_SYNTHETIC_MANIFEST="true"` |

---

## Local Testing

Requires **Node.js `>= 22.8`**:

```bash
npm ci
npm test
```

Runs all **40 automated tests**, including unit/SQLite state-machine suites and live local Cloudflare `workerd` runtime + persistent-disk restart recovery tests.

---

## Deployment to Your Own Cloudflare Account

1. Copy [`wrangler.example.toml`](wrangler.example.toml) to `wrangler.toml` (gitignored), **change `name = "your-trendrelay-coordinator"` to your own unique Worker name**, and set `ALLOWED_CHAT_ID`.
2. Authenticate and verify the target Cloudflare account before provisioning secrets or deploying (so you never accidentally overwrite an existing Worker):
   ```bash
   npx wrangler login
   npx wrangler whoami
   npx wrangler secret put COORDINATOR_API_KEY
   npx wrangler secret put COORDINATOR_ADMIN_API_KEY
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   ```
3. Deploy:
   ```bash
   npx wrangler deploy
   ```

See [`../docs/API_REFERENCE.md`](../docs/API_REFERENCE.md), [`../docs/CONFIGURATION.md`](../docs/CONFIGURATION.md), and [`../docs/DEPLOYMENT.md`](../docs/DEPLOYMENT.md) for full details.
