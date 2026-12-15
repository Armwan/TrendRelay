# Security Policy

## Supported Versions

| Version | Status | Security Fixes |
| --- | --- | --- |
| `0.9.0-beta.1` (`main`) | Active beta | Best-effort |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for suspected security vulnerabilities, credential-handling flaws, or concurrency bypasses.

Instead, report security issues privately using **GitHub Private Vulnerability Reporting** (Security tab → *Report a vulnerability*) on `Armwan/TrendRelay`.

Please include:
- Affected component (`coordinator/src/*`, `scripts/*`, or `workflows/*`)
- Reproduction steps or minimal failing test case
- Expected fail-closed behavior vs. observed behavior

## Security Design Expectations

- Never commit `.env`, `.dev.vars`, `coordinator/wrangler.toml`, private channel IDs, API keys, or Telegram bot tokens.
- Keep `COORDINATOR_API_KEY` (routine) and `COORDINATOR_ADMIN_API_KEY` (administrative) strictly separated.
- Keep `TELEGRAM_BOT_TOKEN` isolated inside Cloudflare Worker Secrets—never inside routine n8n workflows.
- See [`docs/SECURITY_ARCHITECTURE.md`](docs/SECURITY_ARCHITECTURE.md) for the complete threat model and security controls.
