import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unstable_startWorker } from 'wrangler';
import { validatePublishRequest } from '../src/validation.js';
import { createCloudMockTransport } from '../src/cloud-mock-transport.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WRANGLER_CONFIG = path.join(__dirname, '..', 'wrangler.example.toml');
const TEST_API_KEY = 'synthetic-cloud-qa-routine-key-0123456789';
const TEST_ADMIN_KEY = 'synthetic-cloud-qa-admin-key-fedcba987654';

function headers(reqId, ownerId, key = TEST_API_KEY) {
  return {
    authorization: `Bearer ${key}`,
    'content-type': 'application/json',
    'x-trendrelay-timestamp': String(Math.floor(Date.now() / 1000)),
    'x-trendrelay-request-id': reqId,
    'x-trendrelay-owner-id': ownerId
  };
}

function manifestItem(postNum, articleUrl) {
  const link = `https://www.techmeme.com/000000/p${postNum}#a000000p${postNum}`;
  return {
    title: `[QA] Synthetic Story ${postNum} (Desk)`,
    link,
    guid: link,
    isoDate: new Date(Date.now() - 1200000).toISOString(),
    content: articleUrl
      ? `<P><B><A href="${articleUrl}">Story ${postNum}</A></B></P>`
      : `<P><A href="${link}">Permalink</A> Techmeme only</P>`
  };
}

test('Cloud QA: strict synthetic manifest rejects unrecognized synthetic fixtures and fails closed on inconsistent transport config', () => {
  const nowMs = Date.now();
  const cfg = { maxPostsPerCycle: 3, maxNewsAgeHours: 24, allowRealContent: false, strictSyntheticManifest: true };
  // Unlisted synthetic item rejected even with synthetic title + example.com link
  assert.throws(() => validatePublishRequest({
    synthetic: true,
    items: [manifestItem(888, 'https://example.com/qa/unlisted?id=888')]
  }, cfg, nowMs), /UNAUTHORIZED_SYNTHETIC_FIXTURE/);
  // Listed item with wrong article_key rejected
  assert.throws(() => validatePublishRequest({
    synthetic: true,
    items: [manifestItem(901, 'https://example.com/qa/wrong-key')]
  }, cfg, nowMs), /UNAUTHORIZED_SYNTHETIC_FIXTURE/);
  // Cloud mock transport fails closed if ALLOW_REAL_CONTENT=true
  assert.throws(() => createCloudMockTransport(null, { ALLOWED_CHAT_ID: '-1001234567890', ALLOW_REAL_CONTENT: 'true' }), /INVALID_TRANSPORT_CONFIG/);
});

test('Cloud QA: cloud_qa_mock runs in workerd with ZERO TELEGRAM_BOT_TOKEN, enforces manifest, durable counters, contention, and scoped QA cleanup', async () => {
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trendrelay-c1-mock-'));
  const worker = await unstable_startWorker({
    config: WRANGLER_CONFIG,
    dev: { remote: false, persist: persistDir, inspector: false, liveReload: false },
    bindings: {
      TRANSPORT_MODE: { type: 'plain_text', value: 'cloud_qa_mock' },
      STRICT_SYNTHETIC_MANIFEST: { type: 'plain_text', value: 'true' },
      ALLOWED_CHAT_ID: { type: 'plain_text', value: '-1001234567890' },
      PROTECTED_MESSAGE_IDS: { type: 'plain_text', value: '2' },
      ALLOW_REAL_CONTENT: { type: 'plain_text', value: 'false' },
      OPERATING_MODE: { type: 'plain_text', value: '' },
      COORDINATOR_API_KEY: { type: 'secret_text', value: TEST_API_KEY },
      COORDINATOR_ADMIN_API_KEY: { type: 'secret_text', value: TEST_ADMIN_KEY }
      // Intentionally NO TELEGRAM_BOT_TOKEN bound!
    }
  });

  try {
    // 1. Status explicitly reports cloud_qa_mock + strict_synthetic_manifest + durable mock_metrics
    const st = await (await worker.fetch('http://localhost/v1/status', { headers: headers('c1-st-001', 'qa') })).json();
    assert.equal(st.transport_mode, 'cloud_qa_mock');
    assert.equal(st.strict_synthetic_manifest, true);
    assert.equal(st.allow_real_content, false);
    assert.equal(st.mock_metrics.send_count, 0);

    // 2. Unrecognized synthetic fixture rejected (403)
    const bad = await worker.fetch('http://localhost/v1/publish', {
      method: 'POST',
      headers: headers('c1-bad-001', 'qa-tester'),
      body: JSON.stringify({ synthetic: true, items: [manifestItem(888, 'https://example.com/qa/unlisted?id=888')] })
    });
    assert.equal(bad.status, 403);

    // 3. Genuine overlapping requests on p901 (350 ms controlled mock delay): 1 succeeds, 1 hits 409!
    const p1 = worker.fetch('http://localhost/v1/publish', {
      method: 'POST',
      headers: headers('c1-ovl-001', 'wf01-a'),
      body: JSON.stringify({ synthetic: true, items: [manifestItem(901, 'https://example.com/qa/story-901?id=901&utm_source=qa')] })
    });
    await new Promise(r => setTimeout(r, 80));
    const p2 = worker.fetch('http://localhost/v1/publish', {
      method: 'POST',
      headers: headers('c1-ovl-002', 'wf01-b'),
      body: JSON.stringify({ synthetic: true, items: [manifestItem(901, 'https://example.com/qa/story-901?id=901')] })
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 409);

    // 4. Controlled uncertain delivery fixture p999 -> 502 + blocks cleanup until reconciled
    const unc = await worker.fetch('http://localhost/v1/publish', {
      method: 'POST',
      headers: headers('c1-unc-001', 'wf01-c'),
      body: JSON.stringify({ synthetic: true, items: [manifestItem(999, 'https://example.com/qa/story-999?id=999')] })
    });
    assert.equal(unc.status, 502);

    const blockedCleanup = await worker.fetch('http://localhost/v1/qa/cleanup', {
      method: 'POST',
      headers: headers('c1-cln-000', 'admin', TEST_ADMIN_KEY),
      body: '{}'
    });
    assert.equal(blockedCleanup.status, 409);

    // Reconcile row 2 (p999) with admin key, then run scoped QA cleanup
    const rec = await worker.fetch('http://localhost/v1/reconcile', {
      method: 'POST',
      headers: headers('c1-rec-001', 'admin', TEST_ADMIN_KEY),
      body: JSON.stringify({
        row_id: 2,
        expected_operation_id: 'c1-unc-001',
        expected_generation: 2,
        expected_state: 'uncertain_delivery',
        target_state: 'retired',
        verification_note: 'Cloud QA mock uncertain delivery reconciled'
      })
    });
    assert.equal(rec.status, 200);

    const cln = await worker.fetch('http://localhost/v1/qa/cleanup', {
      method: 'POST',
      headers: headers('c1-cln-001', 'admin', TEST_ADMIN_KEY),
      body: '{}'
    });
    assert.equal(cln.status, 200);
    const clnJson = await cln.json();
    assert.equal(clnJson.removed_qa_rows, 2);

    const stFinal = await (await worker.fetch('http://localhost/v1/status', { headers: headers('c1-st-002', 'qa') })).json();
    assert.equal(stFinal.total_rows, 0);
    assert.equal(stFinal.unresolved_count, 0);
    assert.equal(stFinal.mock_metrics.send_count, 2);
  } finally {
    await worker.dispose();
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
});
