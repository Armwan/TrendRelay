import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { wrapNodeSqlite, migrateSchema } from '../src/storage.js';
import { CoordinatorEngine, STATES } from '../src/state-machine.js';
import { validatePublishRequest } from '../src/validation.js';
import { authenticateRequest, readBoundedJsonBody, sha256Hex } from '../src/authentication.js';
import { createTelegramTransport } from '../src/telegram-transport.js';

const ROUTINE_KEY = 'test-routine-fixture-key-aaaaaaaaaaaaaaaa';
const ADMIN_KEY = 'test-admin-fixture-key-bbbbbbbbbbbbbbbbbb';
const ALLOWED_CHAT_ID = '-1001234567890';
const MOCK_TOKEN = 'synthetic-mock-token';

function makeHarness(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trendrelay-hardening-'));
  const dbPath = path.join(dir, 'coord.sqlite');
  const db = new DatabaseSync(dbPath);
  const store = wrapNodeSqlite(db);
  const clock = { current: opts.now ?? Date.UTC(2026, 11, 14, 18, 0, 0), now() { return this.current; } };
  migrateSchema(store, clock.now());

  let seq = 300;
  const sent = [];
  const deleted = [];
  let sendFn = async (p) => { sent.push(p); return { message_id: String(++seq), chat_id: ALLOWED_CHAT_ID }; };
  let delFn = async (m) => { deleted.push(String(m)); return { deleted: true, message_id: String(m) }; };

  const config = {
    maxPostsPerCycle: 3,
    maxPostsPerDay: opts.maxPostsPerDay ?? 30,
    maxNewsAgeHours: 24,
    retentionTtlHours: 24,
    leaseMs: opts.leaseMs ?? 2000,
    rateLimitPerMinute: 60,
    allowRealContent: false,
    protectedMessageIds: ['2']
  };
  const engine = new CoordinatorEngine(store, { sendMessage: p => sendFn(p), deleteMessage: m => delFn(m) }, config, clock);
  return {
    db, store, clock, config, engine, sent, deleted,
    setSend: fn => { sendFn = fn; },
    setDel: fn => { delFn = fn; },
    cleanup: () => { try { db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

function synthItem(num, nowMs) {
  const iso = new Date(nowMs - 1800000).toISOString();
  const link = `https://www.techmeme.com/261214/p${String(num).padStart(2, '0')}#a261214p${String(num).padStart(2, '0')}`;
  return {
    title: `[QA] Synthetic Item ${num} (Desk)`,
    link,
    guid: link,
    isoDate: iso,
    content: `<P><B><A href="https://example.com/hardening/${num}?id=${num}">Item ${num}</A></B></P>`
  };
}

async function doPublish(h, reqId, ownerId, items) {
  const body = { synthetic: true, items };
  const validated = validatePublishRequest(body, h.config, h.clock.now());
  const payloadHash = await sha256Hex(JSON.stringify(body));
  return await h.engine.publishBatch({ requestId: reqId, ownerId, payloadHash, validatedItems: validated.items, synthetic: true });
}

// 1 & 2: Routine API key cannot authorize reconciliation; unauthorized admin recovery fails closed
test('Hardening 1 & 2: routine key cannot authorize /v1/reconcile and missing/duplicate admin key fails closed', () => {
  const nowMs = Date.UTC(2026, 11, 14, 18, 0, 0);
  const headers = (key) => ({
    authorization: `Bearer ${key}`,
    'x-trendrelay-timestamp': String(Math.floor(nowMs / 1000)),
    'x-trendrelay-request-id': 'req-admin-0001',
    'x-trendrelay-owner-id': 'admin-op'
  });
  const reqRoutine = new Request('https://coord.example/v1/reconcile', { method: 'POST', headers: headers(ROUTINE_KEY) });
  const env = { COORDINATOR_API_KEY: ROUTINE_KEY, COORDINATOR_ADMIN_API_KEY: ADMIN_KEY };
  assert.throws(() => authenticateRequest(reqRoutine, env, nowMs, { mutating: true, scope: 'admin' }), /ADMIN_AUTHENTICATION_FAILED/);
  // Missing admin key or equal to routine key fails closed (503)
  assert.throws(() => authenticateRequest(reqRoutine, { COORDINATOR_API_KEY: ROUTINE_KEY }, nowMs, { mutating: true, scope: 'admin' }), /COORDINATOR_ADMIN_AUTH_NOT_CONFIGURED/);
  assert.throws(() => authenticateRequest(reqRoutine, { COORDINATOR_API_KEY: ROUTINE_KEY, COORDINATOR_ADMIN_API_KEY: ROUTINE_KEY }, nowMs, { mutating: true, scope: 'admin' }), /COORDINATOR_ADMIN_AUTH_NOT_CONFIGURED/);
  // Valid distinct admin key succeeds
  const reqAdmin = new Request('https://coord.example/v1/reconcile', { method: 'POST', headers: headers(ADMIN_KEY) });
  const res = authenticateRequest(reqAdmin, env, nowMs, { mutating: true, scope: 'admin' });
  assert.equal(res.scope, 'admin');
});

// 3, 4 & 5: Reconciliation during delayed in-flight send, during in-flight delete, and on expired lease all rejected
test('Hardening 3, 4 & 5: reconciliation during in-flight send/delete or expired lease is rejected fail-closed', async () => {
  const h = makeHarness({ leaseMs: 1000 });
  try {
    let releaseSend;
    h.setSend(async (p) => { h.sent.push(p); await new Promise(r => { releaseSend = r; }); return { message_id: '301', chat_id: ALLOWED_CHAT_ID }; });

    const p1 = doPublish(h, 'req-inflight-01', 'wf01', [synthItem(1, h.clock.now())]);
    await new Promise(r => setTimeout(r, 15));
    // Advance clock past lease expiry while send is still active
    h.clock.current += 10000;

    // Reconciliation during active send is blocked immediately
    assert.throws(() => h.engine.reconcile({
      requestId: 'req-rec-01', ownerId: 'admin', payloadHash: 'h1',
      rowId: 1, expectedOperationId: 'req-inflight-01', expectedGeneration: 1,
      expectedState: STATES.SEND_IN_PROGRESS, targetState: STATES.RETIRED,
      verificationNote: 'Attempted reconcile during active send', operatorConfirmedProcessHalted: true
    }), /RECONCILIATION_BLOCKED_ACTIVE_EXECUTION/);

    releaseSend();
    await assert.rejects(() => p1, /OPERATION_LEASE_EXPIRED/);

    // Now resolve row 1 cleanly so we can test in-flight deletion
    h.engine.reconcile({
      requestId: 'req-rec-02', ownerId: 'admin', payloadHash: 'h2',
      rowId: 1, expectedOperationId: 'req-inflight-01', expectedGeneration: 1,
      expectedState: STATES.RECONCILIATION_REQUIRED, targetState: STATES.PUBLISHED,
      telegramMessageId: '301', verificationNote: 'Verified message 301 delivered in channel'
    });

    // Advance +25h and hold Telegram delete open
    h.clock.current += 25 * 3600000;
    let releaseDel;
    h.setDel(async (m) => { h.deleted.push(String(m)); await new Promise(r => { releaseDel = r; }); return { deleted: true, message_id: String(m) }; });
    const retP = h.engine.runRetention({ requestId: 'req-ret-del-01', ownerId: 'wf03', payloadHash: 'hd1' });
    await new Promise(r => setTimeout(r, 15));

    assert.throws(() => h.engine.reconcile({
      requestId: 'req-rec-03', ownerId: 'admin', payloadHash: 'h3',
      rowId: 1, expectedOperationId: 'req-ret-del-01', expectedGeneration: 3,
      expectedState: STATES.DELETION_IN_PROGRESS, targetState: STATES.RETIRED,
      verificationNote: 'Attempted reconcile during active delete', operatorConfirmedProcessHalted: true
    }), /RECONCILIATION_BLOCKED_ACTIVE_EXECUTION/);

    releaseDel();
    await retP;
  } finally { h.cleanup(); }
});

// 6, 7, 8, 9 & 10: Competing writer blocked, late ack cannot overwrite reconciled state, invalid op_id, protected ID 2, replayed reconcile, duplicate msg ID
test('Hardening 6–10: invalid op_id, protected message ID 2, duplicate message ID, late ack blocked, and replayed reconciliation idempotent', async () => {
  const h = makeHarness();
  try {
    // Publish row 1 cleanly (message_id 301)
    await doPublish(h, 'req-ok-01', 'wf01', [synthItem(1, h.clock.now())]);

    // Publish row 2 and fail Telegram ack -> uncertain_delivery
    h.setSend(async () => { throw new Error('TIMEOUT'); });
    await assert.rejects(() => doPublish(h, 'req-unc-02', 'wf01', [synthItem(2, h.clock.now())]), /TELEGRAM_DELIVERY_UNCERTAIN/);

    // 6: Competing writer blocked while unresolved
    await assert.rejects(() => doPublish(h, 'req-comp-03', 'wf01-other', [synthItem(3, h.clock.now())]), /UNRESOLVED_OPERATION_BLOCKS_MUTATION/);

    // 8: Invalid operation_id rejected
    assert.throws(() => h.engine.reconcile({
      requestId: 'req-rec-badop', ownerId: 'admin', payloadHash: 'hb1',
      rowId: 2, expectedOperationId: 'wrong-op-id', expectedGeneration: 2,
      expectedState: STATES.UNCERTAIN_DELIVERY, targetState: STATES.RETIRED,
      verificationNote: 'Operator verified channel absence'
    }), /RECONCILIATION_PRECONDITION_FAILED/);

    // 9: Protected message ID 2 rejected in reconciliation
    assert.throws(() => h.engine.reconcile({
      requestId: 'req-rec-prot', ownerId: 'admin', payloadHash: 'hb2',
      rowId: 2, expectedOperationId: 'req-unc-02', expectedGeneration: 2,
      expectedState: STATES.UNCERTAIN_DELIVERY, targetState: STATES.PUBLISHED,
      telegramMessageId: '2', verificationNote: 'Trying to bind protected ID 2'
    }), /PROTECTED_MESSAGE_ID/);

    // Duplicate Telegram message ID (301 already on row 1) rejected
    assert.throws(() => h.engine.reconcile({
      requestId: 'req-rec-dupmsg', ownerId: 'admin', payloadHash: 'hb3',
      rowId: 2, expectedOperationId: 'req-unc-02', expectedGeneration: 2,
      expectedState: STATES.UNCERTAIN_DELIVERY, targetState: STATES.PUBLISHED,
      telegramMessageId: '301', verificationNote: 'Trying to reuse existing message ID 301'
    }), /DUPLICATE_TELEGRAM_MESSAGE_ID/);

    // Valid reconciliation succeeds and writes audit row
    const recArgs = {
      requestId: 'req-rec-valid-01', ownerId: 'admin', payloadHash: 'hv1',
      rowId: 2, expectedOperationId: 'req-unc-02', expectedGeneration: 2,
      expectedState: STATES.UNCERTAIN_DELIVERY, targetState: STATES.RETIRED,
      verificationNote: 'Operator verified message did not arrive in channel'
    };
    const r1 = h.engine.reconcile(recArgs);
    assert.equal(r1.replayed, false);
    assert.equal(r1.body.remaining_unresolved, 0);
    assert.equal(h.store.get('SELECT COUNT(*) AS c FROM reconciliation_audit').c, 1);

    // 10: Replayed reconciliation returns cached 200 without duplicating audit or mutation
    const r2 = h.engine.reconcile(recArgs);
    assert.equal(r2.replayed, true);
    assert.equal(h.store.get('SELECT COUNT(*) AS c FROM reconciliation_audit').c, 1);

    // 7: Late acknowledgement from old op/generation cannot overwrite reconciled state
    assert.throws(
      () => h.engine.transitionPublicationTx(2, STATES.UNCERTAIN_DELIVERY, STATES.PUBLISHED, { operationId: 'req-unc-02', ownerId: 'wf01', generation: 2 }, { telegram_message_id: '399' }),
      /STALE_OPERATION_REJECTED/
    );
  } finally { h.cleanup(); }
});

// 11 & 12: Real headline relabeled as synthetic is rejected; valid authorized synthetic fixture accepted; nonstandard port & inconsistent timestamps rejected
test('Hardening 11 & 12: real headline relabeled synthetic rejected; authorized synthetic accepted; port & timestamp boundaries enforced', () => {
  const nowMs = Date.UTC(2026, 11, 14, 18, 0, 0);
  const cfg = { maxPostsPerCycle: 3, maxNewsAgeHours: 24, allowRealContent: false };

  // 11a: Real headline relabeled synthetic -> rejected
  assert.throws(() => validatePublishRequest({
    synthetic: true,
    items: [{
      title: 'Nvidia unveils next-gen GPU roadmap (Author/Reuters)',
      link: 'https://www.techmeme.com/261214/p44#a261214p44',
      guid: 'https://www.techmeme.com/261214/p44#a261214p44',
      isoDate: new Date(nowMs - 1800000).toISOString(),
      content: '<P><B><A href="https://www.reuters.com/technology/example">Headline</A></B></P>'
    }]
  }, cfg, nowMs), /UNAUTHORIZED_SYNTHETIC_FIXTURE/);

  // 11b: Synthetic title paired with real news domain -> rejected
  assert.throws(() => validatePublishRequest({
    synthetic: true,
    items: [{
      title: '[SYNTHETIC] Real domain sneak attempt (Desk)',
      link: 'https://www.techmeme.com/261214/p45#a261214p45',
      guid: 'https://www.techmeme.com/261214/p45#a261214p45',
      isoDate: new Date(nowMs - 1800000).toISOString(),
      content: '<P><B><A href="https://www.nytimes.com/2026/12/14/tech/story.html">Headline</A></B></P>'
    }]
  }, cfg, nowMs), /UNAUTHORIZED_SYNTHETIC_FIXTURE/);

  // Nonstandard Techmeme port rejected
  assert.throws(() => validatePublishRequest({
    synthetic: true,
    items: [{ ...synthItem(1, nowMs), link: 'https://www.techmeme.com:8443/261214/p01', guid: 'https://www.techmeme.com:8443/261214/p01' }]
  }, cfg, nowMs), /INVALID_TECHMEME_URL/);

  // Inconsistent pubDate vs isoDate rejected
  assert.throws(() => validatePublishRequest({
    synthetic: true,
    items: [{ ...synthItem(1, nowMs), pubDate: new Date(nowMs - 7200000).toUTCString() }]
  }, cfg, nowMs), /INCONSISTENT_TIMESTAMPS/);

  // 12: Valid authorized synthetic fixture accepted
  const ok = validatePublishRequest({ synthetic: true, items: [synthItem(1, nowMs)] }, cfg, nowMs);
  assert.equal(ok.items.length, 1);
  assert.match(ok.items[0].telegramPayload.text, /SYNTHETIC TEST — NOT REAL NEWS/);
});

// 13, 14, 15 & 18: Delayed response body timeout, unexpected redirect rejected, oversized upstream response rejected, mock endpoint gated
test('Hardening 13, 14, 15 & 18: end-to-end body timeout, redirect rejection, oversized response rejection, and endpoint restriction', async () => {
  const baseEnv = {
    TELEGRAM_BOT_TOKEN: MOCK_TOKEN,
    ALLOWED_CHAT_ID,
    TELEGRAM_TIMEOUT_MS: '80',
    MAX_TELEGRAM_RESPONSE_BYTES: '512',
    ALLOW_MOCK_TELEGRAM_TRANSPORT: 'true',
    TELEGRAM_API_BASE: 'http://127.0.0.1:19999'
  };

  // 13: Delayed response body triggers configured timeout AFTER headers resolve
  const slowBodyFetch = async (_url, init) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    body: new ReadableStream({
      start(controller) {
        const timer = setTimeout(() => {
          controller.enqueue(new TextEncoder().encode('{"ok":true}'));
          controller.close();
        }, 500);
        init.signal?.addEventListener('abort', () => { clearTimeout(timer); });
      }
    })
  });
  const tSlow = createTelegramTransport(baseEnv, slowBodyFetch);
  await assert.rejects(() => tSlow.sendMessage({ text: 'hi', reply_markup: { inline_keyboard: [] } }), /TELEGRAM_DELIVERY_UNCERTAIN|TELEGRAM_TIMEOUT/);

  // 14: Unexpected upstream redirect rejected (redirect: 'manual')
  const redirectFetch = async (_url, init) => {
    assert.equal(init.redirect, 'manual');
    return { ok: false, status: 302, type: 'basic', headers: new Headers({ location: 'https://evil.example/' }) };
  };
  const tRedir = createTelegramTransport(baseEnv, redirectFetch);
  await assert.rejects(() => tRedir.sendMessage({ text: 'hi', reply_markup: { inline_keyboard: [] } }), /TELEGRAM_REDIRECT_REJECTED/);

  // 15: Oversized upstream response fails closed
  const bigFetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-length': '999999' }),
    text: async () => 'x'.repeat(1000)
  });
  const tBig = createTelegramTransport(baseEnv, bigFetch);
  await assert.rejects(() => tBig.sendMessage({ text: 'hi', reply_markup: { inline_keyboard: [] } }), /TELEGRAM_RESPONSE_TOO_LARGE/);

  // 18: Non-official Telegram endpoint rejected when ALLOW_MOCK_TELEGRAM_TRANSPORT !== 'true'
  const tBlocked = createTelegramTransport({ ...baseEnv, ALLOW_MOCK_TELEGRAM_TRANSPORT: 'false' }, async () => { throw new Error('SHOULD_NOT_CALL_NETWORK'); });
  await assert.rejects(() => tBlocked.sendMessage({ text: 'hi', reply_markup: { inline_keyboard: [] } }), /INVALID_TELEGRAM_ENDPOINT/);
});

// 16 & 17: Identical request ID across different routes rejected; UTC midnight budget cannot be bypassed; streaming oversized body rejected
test('Hardening 16 & 17: cross-route request ID rejected, UTC midnight budget enforced, and streaming oversized request rejected', async () => {
  const h = makeHarness({ now: Date.UTC(2026, 11, 14, 23, 59, 50), maxPostsPerDay: 1, leaseMs: 30000 });
  try {
    // Reserve on 2026-12-14 23:59:50, confirm crosses UTC midnight to 2026-12-15 00:00:05
    h.setSend(async (p) => {
      h.sent.push(p);
      h.clock.current = Date.UTC(2026, 11, 15, 0, 0, 5);
      return { message_id: '401', chat_id: ALLOWED_CHAT_ID };
    });
    const pub = await doPublish(h, 'req-cross-001', 'wf01', [synthItem(1, h.clock.now())]);
    assert.equal(pub.body.results[0].status, 'published');
    // Row 1 was reserved on 2026-12-14 (utc_day = 2026-12-14)
    assert.equal(h.store.get('SELECT utc_day FROM publications WHERE id = 1').utc_day, '2026-12-14');

    // 16: Reusing exact same request_id on retention route fails closed
    await assert.rejects(
      () => h.engine.runRetention({ requestId: 'req-cross-001', ownerId: 'wf03', payloadHash: 'same-or-diff' }),
      /REQUEST_ID_ROUTE_MISMATCH/
    );

    // Streaming oversized request body without Content-Length header rejected (413)
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(20000));
        controller.enqueue(new Uint8Array(20000));
        controller.close();
      }
    });
    const streamReq = new Request('https://coord.example/v1/publish', { method: 'POST', body: stream, duplex: 'half' });
    await assert.rejects(() => readBoundedJsonBody(streamReq), /PAYLOAD_TOO_LARGE/);
  } finally { h.cleanup(); }
});
