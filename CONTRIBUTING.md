# Contributing to TrendRelay

Thank you for your interest in contributing to TrendRelay.

## Development Principles

1. **Preserve fail-closed safety:** Never weaken authentication scopes, operating-window gates, synthetic manifest checks, single-writer mutation guards, or uncertain-delivery halting.
2. **Never hand-edit generated workflows:** Edit source helpers in `scripts/` and regenerate `workflows/*.json` via `npm run build`.
3. **Zero secrets or live operational data:** Use fictional `example.com` fixtures and generic placeholders (`YOUR_COORDINATOR_URL`, `YOUR_TELEGRAM_CHAT_ID`) only. Never commit real news payloads, channel IDs, credentials, or `coordinator/wrangler.toml`.
4. **Minimal dependencies:** Keep zero runtime dependencies in both the root package and the Cloudflare Worker bundle.

## Local Verification Before Opening a PR

Requires **Node.js `>= 22.8`**:

```bash
npm run build
npm test
npm run security
npm --prefix coordinator ci
npm --prefix coordinator test
git diff --check
```

## Pull Request Process

1. Fork the repository and create a focused feature or bug-fix branch from `main`.
2. Add or update automated regression tests covering your change.
3. Update relevant documentation in `docs/` and `README.md` if behavior, endpoints, or configuration changed.
4. Confirm all local checks and GitHub Actions CI pass cleanly before requesting review.
