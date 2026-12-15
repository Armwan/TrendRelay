# Deployment & Operations Guide

This guide covers safe deployment of the Cloudflare Coordinator and n8n workflows, staged acceptance before enabling schedules, and emergency stop procedures.

---

## 1. Pre-Deployment Checklist

1. **Verify local suite passes:** `npm run build && npm test && npm run security && npm --prefix coordinator ci && npm --prefix coordinator test`.
2. **Prepare Telegram channel:** Create a private channel, add your bot as administrator with **Post Messages** and **Delete Messages** only, and record the `-100xxxxxxxxxx` channel ID.
3. **Provision Cloudflare Coordinator:**
   - Copy `coordinator/wrangler.example.toml` → `coordinator/wrangler.toml`.
   - **Select your own unique Worker `name`** (replace `your-trendrelay-coordinator`) so you do not accidentally deploy over an existing Worker.
   - Set `ALLOWED_CHAT_ID` and any `PROTECTED_MESSAGE_IDS`.
   - Keep `ALLOW_REAL_CONTENT = "false"` and `STRICT_SYNTHETIC_MANIFEST = "true"`.
   - Verify the target Cloudflare account with `npx wrangler whoami` (run `npx wrangler login` first if needed).
   - Upload `COORDINATOR_API_KEY`, `COORDINATOR_ADMIN_API_KEY`, and `TELEGRAM_BOT_TOKEN` via `npx wrangler secret put`.
   - Deploy via `npx wrangler deploy`.
4. **Verify status endpoint:**
   ```bash
   NOW=$(date +%s)
   curl -sS "https://YOUR_COORDINATOR_URL/v1/status" \
     -H "Authorization: Bearer $COORDINATOR_API_KEY" \
     -H "X-TrendRelay-Timestamp: $NOW"
   ```
   Confirm `ok: true`, `transport_mode: "production_telegram"`, `allow_real_content: false`, `unresolved_count: 0`, and `mutation_guard.locked: false`.

---

## 2. Staged n8n Acceptance

1. **Create `trendrelay_incidents` Data Table** using [`config/data-tables.json`](../config/data-tables.json).
2. **Create `Coordinator API Auth`** (HTTP Header Auth: `Authorization: Bearer <COORDINATOR_API_KEY>`). Do not create a Telegram credential in n8n.
3. **Import and publish `WF-02`** (`workflows/error-handler.json`) with `Record Sanitized Incident` bound and `Operational Alert` left disabled.
4. **Import `WF-04`** (`workflows/telegram-smoke-test.json`), bind `Coordinator API Auth`, replace `https://YOUR_COORDINATOR_URL`, and execute manually:
   - Run 1 delivers 3 labeled synthetic messages (2 Layout A, 1 Layout B).
   - Run 2 suppresses all 3 duplicates (`new_publications: 0`, `duplicate_candidates: 3`).
   - Clean up via `POST /v1/admin/delete-synthetic-qa` using `COORDINATOR_ADMIN_API_KEY`.
5. **Import `WF-01` and `WF-03`**, bind `Coordinator API Auth` and `WF-02` Error Workflow, verify `Etc/UTC`, `180s` timeout, payload persistence disabled, and `retryOnFail: false`.

---

## 3. Enabling Bounded Real-Source Operation (Optional)

Only proceed after confirming your lawful source-usage basis and execution budget:

1. **Calculate execution budget:**
   - 15-minute `WF-01` (`96`/day) + 60-minute `WF-03` (`24`/day) = `120` executions/day (`~3,600`/month).
   - For bounded evaluation on n8n Cloud Trial (`1,000` executions): 6 days publishing (`576` runs) + 6 days + 25h retention drain (`169` runs) = `745` nominal runs (`~910` with 10% safety margin and emergency stop buffer).
   - For sustained continuous operation, see [`docs/SELF_HOSTING.md`](SELF_HOSTING.md).
2. **Configure matching UTC operating windows** in both `coordinator/wrangler.toml` (`ALLOW_REAL_CONTENT = "true"`, `OPERATING_MODE`, `OPERATING_START_AT_UTC`, `OPERATING_PUBLISH_END_AT_UTC`, `OPERATING_MAINTENANCE_END_AT_UTC` with `>= 24h` drain) and `WF-01` / `WF-03`, then redeploy the Coordinator.
3. **Execute `WF-01` manually once** while `Schedule Trigger` is still disabled. Inspect `Validate Coordinator Response` and verify actual Telegram messages.
4. **Execute `WF-03` manually once** to verify `ok: true` and zero unintended deletions.
5. **Enable `Schedule Trigger` and publish `WF-01` and `WF-03`.** Observe at least one subsequent automatic cycle via `npx wrangler tail` and Telegram channel inspection.
6. **Manual cutoff deactivation:** Unpublish `WF-01` at `publish_end_at_utc` and `WF-03` at `maintenance_end_at_utc` so scheduled ticks stop consuming n8n executions even after the fail-closed gates trip.

---

## 4. Emergency Stop & Takedown Procedures

### Immediate Publish Halt (Dual-Layer)
1. **n8n layer:** Unpublish `WF-01` immediately in the n8n UI (leave `WF-03` running until the 24-hour retention drain finishes if you want automatic TTL cleanup).
2. **Server-side Coordinator kill switch:** Set `ALLOW_REAL_CONTENT = "false"` in `coordinator/wrangler.toml` and run `npx wrangler deploy` inside `coordinator/`. All `POST /v1/publish` real-content calls immediately fail closed with `403 REAL_CONTENT_DISABLED` while `POST /v1/retention/run` and `POST /v1/admin/takedown` continue working.

### Individual Message Takedown
Call `POST /v1/admin/takedown` authenticated with `COORDINATOR_ADMIN_API_KEY` (see [`examples/takedown-request.json`](../examples/takedown-request.json)). Protected message IDs are permanently rejected (`403 PROTECTED_MESSAGE_ID`).
