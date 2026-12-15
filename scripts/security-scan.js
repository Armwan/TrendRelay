'use strict';
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

function scan(rootDir = root) {
  const findings = [];
  const secretPatterns = [
    /\b\d{7,12}:[A-Za-z0-9_-]{30,}\b/,
    /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
    /Bearer\s+[A-Za-z0-9_.-]{16,}/i,
    /"(?:client_secret|access_token|refresh_token|apiKey|bot_token)"\s*:\s*"(?!YOUR_|PLACEHOLDER)[^"\s]{8,}"/i
  ];

  const ignoredDirs = new Set(['.git', 'node_modules', 'runtime', '.wrangler']);

  function walk(dir) {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ignoredDirs.has(f.name)) continue;
      const p = path.join(dir, f.name);
      if (f.isDirectory()) {
        walk(p);
        continue;
      }
      const rel = path.relative(rootDir, p).replace(/\\/g, '/');
      if (/\.(png|jpg|jpeg|webp|ico|woff2?)$/i.test(f.name)) continue;
      const data = fs.readFileSync(p, 'utf8');

      if (secretPatterns.some(re => re.test(data))) {
        findings.push(rel + ': possible secret or token pattern');
      }

      if (rel.startsWith('workflows/') && rel.endsWith('.json')) {
        const w = JSON.parse(data);
        if (w.active !== false) findings.push(rel + ': workflow must be inactive by default');
        if (Object.keys(w.pinData || {}).length) findings.push(rel + ': pinned data found');
        if (w.nodes.some(n => n.credentials)) findings.push(rel + ': embedded credential binding');
        for (const n of w.nodes) {
          if (n.type === 'n8n-nodes-base.scheduleTrigger' && n.disabled !== true) {
            findings.push(rel + ': schedule trigger must be disabled by default');
          }
        }
      }

      if (/^\.env/.test(f.name) && f.name !== '.env.example') {
        findings.push(rel + ': unignored environment file');
      }
      if (/^\.dev\.vars/.test(f.name) && f.name !== '.dev.vars.example') {
        findings.push(rel + ': local wrangler secret file');
      }
      if (rel === 'coordinator/wrangler.toml') {
        findings.push(rel + ': deployment-specific wrangler.toml must not be committed (use wrangler.example.toml)');
      }
    }
  }

  walk(rootDir);
  return findings;
}

if (require.main === module) {
  const findings = scan();
  console.log(findings.length ? findings.join('\n') : 'PASS: no secrets, credential bindings, pinned data, active schedules, or deployment-specific files detected.');
  process.exitCode = findings.length ? 1 : 0;
}

module.exports = { scan };
