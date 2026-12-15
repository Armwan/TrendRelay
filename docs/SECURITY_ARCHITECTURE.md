# Security Architecture

TrendRelay applies defense-in-depth across credential isolation, least-privilege API scoping, input validation, outbound transport hardening, and fail-closed defaults.

---

## 1. Trust Boundaries & Least Privilege

| Credential / Secret | Storage Location | Permitted Scope | Prohibited Access |
| --- | --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | Cloudflare Worker Secret only | `coordinator/src/telegram-transport.js` → `https://api.telegram.org` | Never stored in n8n, workflow JSON, `wrangler.toml`, Git, logs, or error responses |
| `COORDINATOR_API_KEY` | Cloudflare Worker Secret + n8n HTTP Header Auth credential | Routine routes only: `GET /v1/status`, `POST /v1/publish`, `POST /v1/retention/run` | Rejected (`401 ADMIN_AUTHENTICATION_FAILED`) on `/v1/reconcile`, `/v1/qa/cleanup`, `/v1/admin/*` |
| `COORDINATOR_ADMIN_API_KEY` | Cloudflare Worker Secret + operator-only admin usage | Administrative routes only: `/v1/reconcile`, `/v1/admin/takedown`, `/v1/admin/delete-synthetic-qa`, `/v1/qa/cleanup` | Never stored in routine n8n workflows; fails closed (`503`) if missing or equal to `COORDINATOR_API_KEY` |

- **Secret comparison:** Uses constant-time byte comparison (`constantTimeEqual` in `coordinator/src/authentication.js`).
- **Minimum entropy guard:** Secrets shorter than 32 characters or matching placeholder patterns (`REPLACE_WITH`, `PLACEHOLDER`) fail closed (`503`).
- **Telegram Bot permissions:** Configure the bot as administrator in the target private channel with **Post Messages** and **Delete Messages** only; disable all other rights.

---

## 2. Request Authentication & Replay Defense

Every request to the Worker passes through `authenticateRequest()` and `readBoundedJsonBody()`:
1. **Bearer token verification** against the route's exact scope (`routine` vs. `admin`).
2. **Timestamp freshness:** `X-TrendRelay-Timestamp` must be UTC epoch seconds within `±300` seconds of the Worker's authoritative server clock.
3. **Bounded streaming body read:** Both `Content-Length` and incremental stream chunks are enforced against `MAX_BODY_BYTES = 32 KiB` (`413 PAYLOAD_TOO_LARGE`).
4. **Scoped idempotency hashing:** Canonical JSON is hashed with SHA-256 and bound to `(request_id, route_scope, payload_hash)`. Reusing a request ID across routes or with altered body content fails closed with `409`.

---

## 3. Input Validation & Content Injection Controls

- **Forbidden caller overrides:** Top-level fields such as `chat_id`, `text`, `reply_markup`, `allow_real_content`, `fencing_token`, `generation`, `now`, and `owner_override` are rejected (`400 FORBIDDEN_CALLER_FIELD`).
- **Independent server-side validation:** The Coordinator does not trust n8n's normalization blindly; it re-validates Techmeme HTTPS permalinks (rejecting nonstandard ports and non-Techmeme hosts), recomputes `post_id` and `article_key` (rejecting mismatches with `FORGED_POST_ID` / `FORGED_ARTICLE_KEY`), enforces age bounds (`<= 24h`, not future-dated), and caps title (`1,000` chars), description (`20,000` chars), URL (`2,048` chars), and candidate count (`<= 25`).
- **HTML escaping & safe URLs:** Every headline and extracted publisher is HTML-escaped (`&`, `<`, `>`, `"`). URLs permit only strict HTTP(S) ASCII syntax (`javascript:`, `data:`, `ftp:`, and embedded `user:pass@` credentials are rejected).
- **XML safety (local parser):** Rejects `<!DOCTYPE`, `<!ENTITY`, `<?xml-stylesheet`, oversized XML (`> 512 KiB`), and `> 100` items.
- **Unconditional synthetic manifest enforcement:** When `synthetic === true` and `STRICT_SYNTHETIC_MANIFEST === "true"`, only explicitly registered fixtures in `coordinator/src/synthetic-manifest.js` are accepted—even when `ALLOW_REAL_CONTENT === "true"`. Real headlines relabeled with `synthetic: true` fail closed (`403 UNAUTHORIZED_SYNTHETIC_FIXTURE`).

---

## 4. Outbound Telegram Transport Hardening (`coordinator/src/telegram-transport.js`)

- **Fixed destination:** `ALLOWED_CHAT_ID` is configured in Worker bindings and validated against `/^-100[0-9]+$/`. Callers cannot change the target channel.
- **Official endpoint lock:** Outbound calls are restricted to `https://api.telegram.org`. Loopback mock URLs (`http://127.0.0.1:<port>` or `http://localhost:<port>`) are permitted only when `ALLOW_MOCK_TELEGRAM_TRANSPORT === "true"` in isolated local tests.
- **No redirects (`redirect: 'manual'`):** Prevents any `3xx` redirect from forwarding the bot-token URL path to a third-party host (`TELEGRAM_REDIRECT_REJECTED`).
- **End-to-end bounded timeout & size cap:** A single `AbortController` covers connection, headers, chunked response reading (`<= 64 KiB`), and JSON parsing.
- **Protected message IDs:** Any message ID listed in `PROTECTED_MESSAGE_IDS` cannot be deleted by TTL retention, synthetic cleanup, takedown, or bound in reconciliation (`403 PROTECTED_MESSAGE_ID`).
- **Sanitized error responses:** Transport exceptions never return URLs, tokens, or raw upstream response bodies—only fixed internal error codes.

---

## 5. Automated Security Scanning (`scripts/security-scan.js`)

Executed locally (`npm run security`) and on every CI push/PR:
- Scans tracked files for Telegram bot token patterns, GitHub PAT patterns, raw `Bearer` tokens, and hardcoded secret JSON keys.
- Verifies every `workflows/*.json` file is `active: false`, has zero `credentials` bindings, zero `pinData`, and all `scheduleTrigger` nodes `disabled: true`.
- Fails if `.env`, `.dev.vars`, or deployment-specific `coordinator/wrangler.toml` is present in the workspace.
