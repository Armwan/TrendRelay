import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unstable_startWorker } from 'wrangler';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WRANGLER_CONFIG = path.join(__dirname, '..', 'wrangler.example.toml');
const TEST_API_KEY = 'synthetic-local-workerd-key-0123456789abcdef';
const TEST_ADMIN_KEY = 'synthetic-local-admin-key-fedcba9876543210';
const TEST_BOT_TOKEN = 'synthetic-local-workerd-mock-token';
const ALLOWED_CHAT_ID = '-1001234567890';

function startMockTelegramServer() {
  const calls = [];
  let mode = 'ok';
  let seq = 200;
  let holdResolve = null;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const method = req.url.split('/').pop();
      calls.push({ method, body });

      if (mode === 'hold') {
        await new Promise(r => { holdResolve = r; });
      }
      if (mode === 'wrong_chat') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: ++seq, chat: { id: -1009999999999 } } }));
        return;
      }
      if (method === 'sendMessage') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { message_id: ++seq, chat: { id: Number(body.chat_id) } } }));
        return;
      }
      if (method === 'deleteMessage') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        calls,
        setMode: (m) => { mode = m; },
        releaseHold: () => { if (holdResolve) { holdResolve(); holdResolve = null; } },
        close: () => new Promise(r => server.close(r))
      });
    });
  });
}

function signedHeaders(reqId, ownerId = 'wf01-workerd-test', apiKey = TEST_API_KEY) {
  return {
    authorization: `Bearer ${apiKey}`,
    'content-type': 'application/json',
    'x-trendrelay-timestamp': String(Math.floor(Date.now() / 1000)),
    'x-trendrelay-request-id': reqId,
    'x-trendrelay-owner-id': ownerId
  };
}

function makeItem(num, noArticle = false) {
  const iso = new Date(Date.now() - 1800000).toISOString();
  const link = `https://www.techmeme.com/261214/p${String(num).padStart(2, '0')}#a261214p${String(num).padStart(2, '0')}`;
  return {
    title: `Workerd Synthetic Story ${num} <demo> & Test (Desk)`,
    link,
    guid: link,
    isoDate: iso,
    content: noArticle
      ? `<P><A href="${link}">Permalink</A> Techmeme only</P>`
      : `<P><B><A href="https://example.com/workerd/s-${num}?id=${num}&utm_source=tm">Story ${num}</A></B></P>`
  };
}

async function bootLocalWorker(persistDir, telegramBaseUrl) {
  return await unstable_startWorker({
    config: WRANGLER_CONFIG,
    dev: {
      remote: false,
      persist: persistDir,
      inspector: false,
      liveReload: false
    },
    bindings: {
      COORDINATOR_API_KEY: { type: 'secret_text', value: TEST_API_KEY },
      COORDINATOR_ADMIN_API_KEY: { type: 'secret_text', value: TEST_ADMIN_KEY },
      TELEGRAM_BOT_TOKEN: { type: 'secret_text', value: TEST_BOT_TOKEN },
      TRANSPORT_MODE: { type: 'plain_text', value: 'local_loopback_mock' },
      STRICT_SYNTHETIC_MANIFEST: { type: 'plain_text', value: 'false' },
      ALLOWED_CHAT_ID: { type: 'plain_text', value: ALLOWED_CHAT_ID },
      PROTECTED_MESSAGE_IDS: { type: 'plain_text', value: '2' },
      ALLOW_REAL_CONTENT: { type: 'plain_text', value: 'false' },
      OPERATING_MODE: { type: 'plain_text', value: '' },
      ALLOW_MOCK_TELEGRAM_TRANSPORT: { type: 'plain_text', value: 'true' },
      TELEGRAM_API_BASE: { type: 'plain_text', value: telegramBaseUrl }
    }
  });
}

test('Cloudflare local workerd + SQLite Durable Object end-to-end concurrency, security, and restart recovery', async () => {
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trendrelay-workerd-'));
  const mockTg = await startMockTelegramServer();
  let worker = await bootLocalWorker(persistDir, mockTg.baseUrl);

  try {
    // 1. Unauthenticated request rejected (401)
    const unauth = await worker.fetch('http://localhost/v1/status');
    assert.equal(unauth.status, 401);

    // 2. Authenticated status check against real SQLite Durable Object
    const statusRes = await worker.fetch('http://localhost/v1/status', { headers: signedHeaders('req-status-01') });
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.allow_real_content, false);
    assert.equal(statusBody.daily_budget_used, 0);

    // 3. Real-content disabled by default (403) & forged article_key rejected (400)
    const realBlocked = await worker.fetch('http://localhost/v1/publish', {
      method: 'POST',
      headers: signedHeaders('req-real-01'),
      body: JSON.stringify({ synthetic: false, items: [makeItem(1)] })
    });
    assert.equal(realBlocked.status, 403);
    assert.equal((await realBlocked.json()).error, 'REAL_CONTENT_DISABLED');

    const forged = await worker.fetch('http://localhost/v1/publish', {
      method: 'POST',
      headers: signedHeaders('req-forged-01'),
      body: JSON.stringify({ synthetic: true, items: [{ ...makeItem(1), article_key: 'https://forged.example/x' }] })
    });
    assert.equal(forged.status, 400);
    assert.equal((await forged.json()).error, 'FORGED_ARTICLE_KEY');

    // 3b. Real Techmeme headline relabeled as synthetic is rejected (403 UNAUTHORIZED_SYNTHETIC_FIXTURE)
    const relabeledReal = await worker.fetch('http://localhost/v1/publish', {
      method: 'POST',
      headers: signedHeaders('req-real-relabel-01'),
      body: JSON.stringify({
        synthetic: true,
        items: [{
          title: 'Major Tech Company Announces New Chip Architecture (Reporter/Bloomberg)',
          link: 'https://www.techmeme.com/261214/p77#a261214p77',
          guid: 'https://www.techmeme.com/261214/p77#a261214p77',
          isoDate: new Date(Date.now() - 1800000).toISOString(),
          content: '<P><B><A href="https://www.bloomberg.com/news/articles/2026-12-14/example">Headline</A></B></P>'
        }]
      })
    });
    assert.equal(relabeledReal.status, 403);
    assert.equal((await relabeledReal.json()).error, 'UNAUTHORIZED_SYNTHETIC_FIXTURE');

    // 4. Synthetic publish (Layout A + Layout B) through real workerd + SQLite DO -> mock Telegram
    const payload1 = JSON.stringify({ synthetic: true, items: [makeItem(1, false), makeItem(2, true)] });
    const pub1 = await worker.fetch('http://localhost/v1/publish', {
      method: 'POST',
      headers: signedHeaders('req-pub-001', 'wf01-exec-1'),
      body: payload1
    });
    assert.equal(pub1.status, 200);
    const pub1Json = await pub1.json();
    assert.equal(pub1Json.results.length, 2);
    assert.equal(pub1Json.results[0].status, 'published');
    assert.equal(pub1Json.results[1].status, 'published');
    assert.equal(mockTg.calls.length, 2);
    assert.equal(mockTg.calls[0].body.chat_id, ALLOWED_CHAT_ID);
    assert.equal(mockTg.calls[0].body.reply_markup.inline_keyboard.length, 2);
    assert.equal(mockTg.calls[1].body.reply_markup.inline_keyboard.length, 1);

    // 5. Idempotent replay (0 new Telegram calls) & modified payload with same request_id (409)
    const replay = await worker.fetch('http://localhost/v1/publish', {
      method: 'POST',
      headers: signedHeaders('req-pub-001', 'wf01-exec-1'),
      body: payload1
    });
    assert.equal(replay.status, 200);
    assert.equal(mockTg.calls.length, 2);

    const mismatch = await worker.fetch('http://localhost/v1/publish', {
      method: 'POST',
      headers: signedHeaders('req-pub-001', 'wf01-exec-1'),
      body: JSON.stringify({ synthetic: true, items: [makeItem(3)] })
    });
    assert.equal(mismatch.status, 409);
    assert.equal((await mismatch.json()).error, 'REQUEST_ID_PAYLOAD_MISMATCH');

    // 5b. Reusing same request_id across a DIFFERENT route (/v1/retention/run) rejected (409 REQUEST_ID_ROUTE_MISMATCH)
    const crossRoute = await worker.fetch('http://localhost/v1/retention/run', {
      method: 'POST',
      headers: signedHeaders('req-pub-001', 'wf03-exec-1'),
      body: JSON.stringify({ max_batch: 5 })
    });
    assert.equal(crossRoute.status, 409);
    assert.equal((await crossRoute.json()).error, 'REQUEST_ID_ROUTE_MISMATCH');

    // 6. Concurrent contention inside real workerd while Telegram fetch is held open
    mockTg.setMode('hold');
    const inFlight = worker.fetch('http://localhost/v1/publish', {
      method: 'POST',
      headers: signedHeaders('req-hold-001', 'wf01-exec-2'),
      body: JSON.stringify({ synthetic: true, items: [makeItem(3)] })
    });
    await new Promise(r => setTimeout(r, 250));

    // Same-owner reacquisition rejected (409)
    const sameOwner = await worker.fetch('http://localhost/v1/publish', {
      method: 'POST',
      headers: signedHeaders('req-hold-002', 'wf01-exec-2'),
      body: JSON.stringify({ synthetic: true, items: [makeItem(4)] })
    });
    assert.equal(sameOwner.status, 409);
    assert.equal((await sameOwner.json()).error, 'SAME_OWNER_REACQUISITION_REJECTED');

    // Different-owner contention rejected (409)
    const diffOwner = await worker.fetch('http://localhost/v1/publish', {
      method: 'POST',
      headers: signedHeaders('req-hold-003', 'wf03-maint'),
      body: JSON.stringify({ synthetic: true, items: [makeItem(4)] })
    });
    assert.equal(diffOwner.status, 409);

    mockTg.setMode('ok');
    mockTg.releaseHold();
    const heldRes = await inFlight;
    assert.equal(heldRes.status, 200);

    // 7. Ambiguous Telegram response (wrong chat_id) -> durable uncertain_delivery -> survives workerd RESTART!
    mockTg.setMode('wrong_chat');
    const badAck = await worker.fetch('http://localhost/v1/publish', {
      method: 'POST',
      headers: signedHeaders('req-uncertain-01', 'wf01-exec-3'),
      body: JSON.stringify({ synthetic: true, items: [makeItem(5)] })
    });
    assert.equal(badAck.status, 502);
    assert.equal((await badAck.json()).error, 'TELEGRAM_DELIVERY_UNCERTAIN');

    // Restart workerd against the EXACT SAME persistent SQLite directory!
    await worker.dispose();
    mockTg.setMode('ok');
    worker = await bootLocalWorker(persistDir, mockTg.baseUrl);

    const statusAfterRestart = await (await worker.fetch('http://localhost/v1/status', { headers: signedHeaders('req-status-02') })).json();
    assert.equal(statusAfterRestart.unresolved_count, 1);
    assert.equal(statusAfterRestart.mutation_guard.locked, true);

    // New publish MUST remain blocked after restart until reconciled!
    const blockedAfterRestart = await worker.fetch('http://localhost/v1/publish', {
      method: 'POST',
      headers: signedHeaders('req-after-restart-01', 'wf01-exec-4'),
      body: JSON.stringify({ synthetic: true, items: [makeItem(6)] })
    });
    assert.equal(blockedAfterRestart.status, 409);
    assert.equal((await blockedAfterRestart.json()).error, 'UNRESOLVED_OPERATION_BLOCKS_MUTATION');

    // Routine API key MUST NOT authorize reconciliation (401 ADMIN_AUTHENTICATION_FAILED)
    const recPayload = JSON.stringify({
      row_id: 4,
      expected_operation_id: 'req-uncertain-01',
      expected_generation: 3,
      expected_state: 'uncertain_delivery',
      target_state: 'retired',
      verification_note: 'Operator checked channel; message was not delivered.'
    });
    const recDenied = await worker.fetch('http://localhost/v1/reconcile', {
      method: 'POST',
      headers: signedHeaders('req-reconcile-01', 'operator-admin', TEST_API_KEY),
      body: recPayload
    });
    assert.equal(recDenied.status, 401);
    assert.equal((await recDenied.json()).error, 'ADMIN_AUTHENTICATION_FAILED');

    // Explicit administrative reconciliation with distinct ADMIN key unlocks the Durable Object cleanly
    const rec = await worker.fetch('http://localhost/v1/reconcile', {
      method: 'POST',
      headers: signedHeaders('req-reconcile-01', 'operator-admin', TEST_ADMIN_KEY),
      body: recPayload
    });
    assert.equal(rec.status, 200);
    const recJson = await rec.json();
    assert.equal(recJson.remaining_unresolved, 0);

    // Replaying the completed reconciliation request_id returns cached 200 without mutating again
    const recReplay = await worker.fetch('http://localhost/v1/reconcile', {
      method: 'POST',
      headers: signedHeaders('req-reconcile-01', 'operator-admin', TEST_ADMIN_KEY),
      body: recPayload
    });
    assert.equal(recReplay.status, 200);
  } finally {
    await worker.dispose();
    await mockTg.close();
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
});
