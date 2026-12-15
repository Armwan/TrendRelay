# Self-Hosting Guide (n8n Community Edition + Cloudflare Coordinator)

Continuous 15-minute RSS polling (`96` runs/day) plus hourly retention (`24` runs/day) consumes roughly **`3,600` executions per 30 days**, which exceeds n8n Cloud Trial limits. Running **self-hosted n8n Community Edition** alongside the **Cloudflare Workers Free Plan Coordinator** removes n8n Cloud execution caps while keeping single-writer state on Cloudflare's serverless SQLite Durable Object.

> **Architecture note:** n8n is a Node.js application and does **not** run inside a Cloudflare Worker. Self-hosted n8n runs on your own Docker host, VPS, or always-on workstation and calls your Cloudflare Coordinator over outbound HTTPS only (no inbound public webhook or tunnel is required by TrendRelay).

---

## 1. Minimum Requirements

- Docker & Docker Compose (or Node.js-based n8n installation) on Linux, macOS, or Windows
- Outbound HTTPS connectivity to:
  - `https://www.techmeme.com/feed.xml` (RSS acquisition)
  - `https://<your-coordinator>.workers.dev` (Coordinator API)
- No inbound port forwarding is required because TrendRelay uses scheduled outbound polling (`Schedule Trigger`), not webhooks.

---

## 2. Example Docker Compose for Self-Hosted n8n

Create a local `docker-compose.yml` outside Git (bind only to `127.0.0.1` unless fronted by a TLS reverse proxy):

```yaml
services:
  n8n:
    image: docker.n8n.io/n8nio/n8n:latest
    restart: unless-stopped
    ports:
      - "127.0.0.1:5678:5678"
    environment:
      - GENERIC_TIMEZONE=UTC
      - TZ=UTC
      - N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true
      - EXECUTIONS_DATA_SAVE_ON_ERROR=none
      - EXECUTIONS_DATA_SAVE_ON_SUCCESS=none
      - EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS=false
      - EXECUTIONS_TIMEOUT=180
      - EXECUTIONS_TIMEOUT_MAX=180
    volumes:
      - n8n_data:/home/node/.n8n

volumes:
  n8n_data:
```

Start n8n:

```bash
docker compose up -d
```

Open `http://127.0.0.1:5678`, complete initial local owner setup, and follow [`docs/QUICKSTART.md`](QUICKSTART.md) Steps 4–5 to import the four workflows and bind `Coordinator API Auth`.

---

## 3. Operational Hardening for Self-Hosted Deployments

1. **Keep Telegram credentials out of n8n:** Even when self-hosting, store `TELEGRAM_BOT_TOKEN` exclusively in Cloudflare Worker Secrets so a compromised or misconfigured local n8n instance cannot bypass the Coordinator's deduplication, daily budgets, or protected-ID rules.
2. **Use `WF-02` Error Handler:** Create the `trendrelay_incidents` table (or adapt `WF-02` to your preferred local log sink if your n8n edition differs on Data Table support) and attach `WF-02` as the Error Workflow for `WF-01` and `WF-03`.
3. **Do not run two n8n instances against the same workflow schedules unless intentionally testing contention:** While the Cloudflare Coordinator prevents duplicate Telegram sends via `409 MUTATION_IN_PROGRESS`, overlapping schedulers generate avoidable error-handler noise.
4. **Monitor clock drift:** Run NTP (`chrony` / `systemd-timesyncd` / Windows Time) on your host; the Coordinator rejects `X-TrendRelay-Timestamp` skew exceeding `±300` seconds (`401 EXPIRED_REQUEST_TIMESTAMP`).
5. **Licensing note:** n8n is governed by its own Sustainable Use License (separate from TrendRelay's MIT License). Review n8n's license terms for your deployment context.
