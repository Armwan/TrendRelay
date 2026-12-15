# Roadmap

## Implemented (`v0.9.0-beta.1`)

- Stateless n8n workflow suite (`WF-01` News Publisher, `WF-02` Error Handler, `WF-03` Retention Maintenance, `WF-04` Synthetic Smoke Test) with zero direct Telegram credentials.
- Cloudflare Workers + SQLite-backed Durable Object single-writer Coordinator (`TrendRelayCoordinator`).
- Bounded candidate scanning (`25` candidates → hard cap `3` publications/cycle, `30`/UTC day) and dual-key `post_id`/`article_key` deduplication.
- Fail-closed uncertain-delivery halting, audited `/v1/reconcile`, 24-hour TTL retention with explicit-null source-field erasure, and audited `/v1/admin/takedown`.
- Bounded UTC operating windows (`>= 24h` retention drain), sanitized `publish_cycle` observability, 64 automated tests (including local `workerd`), and GitHub Actions CI.

## Planned Enhancements (Not Yet Implemented)

- **Generic RSS 2.0 / Atom Source Adapter:** Pluggable, tested adapter interface supporting arbitrary user-configured RSS/Atom feeds beyond the current Techmeme RSS adapter.
- **Configurable Display Timezone:** Environment-configurable display timezone for Telegram message timestamps (currently `Asia/Tehran` display while all internal logic is UTC).
- **Multi-Channel Routing:** Optional per-channel named Durable Object routing keyed by explicit operator-configured channel profiles.
- **Structured Metrics Export:** Optional Prometheus / OpenTelemetry-compatible operational counters alongside `GET /v1/status` and `wrangler tail`.
- **Self-Hosted Docker Reference Stack:** Ready-to-run hardened compose templates for n8n Community Edition paired with local or Cloudflare-hosted Coordinators.

## Explicitly Out of Scope

- Automated scraping, paywall bypassing, or full-article copying.
- AI headline rewriting, summarization, or machine translation that alters original source headlines.
- Blind automatic retries after ambiguous external Telegram delivery failures.
