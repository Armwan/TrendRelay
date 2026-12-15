## Summary
Briefly describe what this pull request changes and why.

## Checklist
- [ ] Regenerated `workflows/*.json` via `npm run build` (no hand-edited workflow exports)
- [ ] `npm test` passes
- [ ] `npm run security` passes
- [ ] `npm --prefix coordinator test` passes (including local `workerd`)
- [ ] `git diff --check` is clean
- [ ] No secrets, tokens, real channel IDs, private instance URLs, or `coordinator/wrangler.toml` included
- [ ] Updated relevant `docs/` or `README.md` where applicable
