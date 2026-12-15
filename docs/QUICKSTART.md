# Quick Start Guide

This guide takes you from cloning TrendRelay to running local tests, deploying your own isolated Cloudflare Coordinator, importing the workflows into n8n, and completing a controlled **synthetic** acceptance test.

---

## 1. Prerequisites

- **Node.js `>= 22.8`** (verify with `node --version`)
- **Cloudflare account** (Wrangler OAuth login; Workers Free Plan supports SQLite Durable Objects)
- **n8n instance** (n8n Cloud or [self-hosted n8n Community Edition](SELF_HOSTING.md))
- **Private Telegram channel** and a Telegram bot added as administrator with **Post Messages** and **Delete Messages** only

---

## 2. Clone and Verify Locally

```bash
git clone https://github.com/Armwan/TrendRelay.git
cd TrendRelay

# Generate the 4 inactive n8n workflows and run root unit + security checks
npm run build
npm test
npm run security

# Install Coordinator dev dependencies (pinned Wrangler) and run all 40 Coordinator + workerd tests
npm --prefix coordinator ci
npm --prefix coordinator test
```

Expected result: **26/26 root tests**, **40/40 Coordinator tests** (including local Cloudflare `workerd` runtime and restart recovery), and **security scan PASS**, with zero external network traffic.

---

## 3. Configure and Deploy the Cloudflare Coordinator

1. Copy the sanitized template to a gitignored local Wrangler file:
   ```bash
   cp coordinator/wrangler.example.toml coordinator/wrangler.toml
   ```
2. Edit `coordinator/wrangler.toml`:
   - **Select your own unique Worker `name`** (replace `your-trendrelay-coordinator`) so you never accidentally overwrite an existing Worker in your Cloudflare account.
   - Set `ALLOWED_CHAT_ID` to your private Telegram channel ID (`-100xxxxxxxxxx`).
   - Optionally list any existing channel message IDs in `PROTECTED_MESSAGE_IDS` (comma-separated) that the Coordinator must never delete.
   - Keep `ALLOW_REAL_CONTENT = "false"` and `STRICT_SYNTHETIC_MANIFEST = "true"` for your initial synthetic verification.
3. Generate two **independent** 256-bit random hex keys (at least 32 characters each):
   ```bash
   node -e "console.log('ROUTINE:', require('crypto').randomBytes(32).toString('hex')); console.log('ADMIN:  ', require('crypto').randomBytes(32).toString('hex'));"
   ```
4. Authenticate Wrangler, verify the active Cloudflare account (`npx wrangler whoami`), and upload the three Worker Secrets:
   ```bash
   cd coordinator
   npx wrangler login
   npx wrangler whoami
   npx wrangler secret put COORDINATOR_API_KEY
   npx wrangler secret put COORDINATOR_ADMIN_API_KEY
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler deploy
   ```
5. Note your deployed Worker URL (`https://<your-worker>.<your-subdomain>.workers.dev`).

---

## 4. Import Workflows into n8n

1. In n8n, create a single **HTTP Header Auth** credential named `Coordinator API Auth`:
   - **Name:** `Authorization`
   - **Value:** `Bearer <YOUR_COORDINATOR_API_KEY>`
   *(Never store `COORDINATOR_ADMIN_API_KEY` or `TELEGRAM_BOT_TOKEN` in routine n8n workflows.)*
2. Create an n8n Data Table named `trendrelay_incidents` matching [`config/data-tables.json`](../config/data-tables.json) (`text`, `execution_id`, `recorded_at` — all `STRING`).
3. Import all four inactive JSON files from [`workflows/`](../workflows/):
   - `workflows/error-handler.json` (`WF-02`) — bind `Record Sanitized Incident` to `trendrelay_incidents`; keep `Operational Alert` disabled; publish `WF-02` so n8n allows referencing it as an Error Workflow.
   - `workflows/telegram-smoke-test.json` (`WF-04`) — replace `https://YOUR_COORDINATOR_URL` with your Worker URL and bind `Coordinator API Auth`.
   - `workflows/news-publisher.json` (`WF-01`) — replace `https://YOUR_COORDINATOR_URL` and `YOUR_TELEGRAM_CHAT_ID` in `Source Configuration`, bind `Coordinator API Auth`, and set `WF-02` as its Error Workflow.
   - `workflows/retention-maintenance.json` (`WF-03`) — replace `https://YOUR_COORDINATOR_URL` and `YOUR_TELEGRAM_CHAT_ID` in `Maintenance Configuration`, bind `Coordinator API Auth`, and set `WF-02` as its Error Workflow.

---

## 5. Run the Synthetic Smoke Test (`WF-04`)

1. Open `WF-04` in n8n and click **Execute workflow** once.
2. Verify that `Validate Coordinator Response` returns `ok: true`, `synthetic: true`, and three confirmed Telegram message IDs (`p921`, `p922`, `p923`).
3. Check your private Telegram channel:
   - Two messages render **Layout A** (`Read Original Article` + `View on Techmeme`).
   - One message renders **Layout B** (`View on Techmeme` only).
   - All three display the `SYNTHETIC TEST — NOT REAL NEWS` header.
4. Click **Execute workflow** a second time and confirm zero additional Telegram messages are sent (all three are skipped with `DUPLICATE_POST_ID`).
5. Clean up the synthetic test messages via `POST /v1/admin/delete-synthetic-qa` using `COORDINATOR_ADMIN_API_KEY` (see [`docs/API_REFERENCE.md`](API_REFERENCE.md)).

---

## 6. Optional Real-Source Activation

Real-content publication remains **disabled** until you:
1. Establish your own lawful authorization or source usage basis (see [`docs/LIMITATIONS.md`](LIMITATIONS.md)).
2. Configure an explicit UTC operating window (`start_at_utc`, `publish_end_at_utc`, `maintenance_end_at_utc` with `>= 24h` drain) in both `coordinator/wrangler.toml` (`ALLOW_REAL_CONTENT = "true"`) and `WF-01` / `WF-03`.
3. Follow [`docs/DEPLOYMENT.md`](DEPLOYMENT.md) step-by-step before enabling any schedule trigger.
