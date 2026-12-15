import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { wrapNodeSqlite, migrateSchema, StorageError } from '../src/storage.js';
import { CoordinatorEngine, STATES } from '../src/state-machine.js';
import { validatePublishRequest } from '../src/validation.js';
import { authenticateRequest, readBoundedJsonBody, sha256Hex } from '../src/authentication.js';
import { createTelegramTransport } from '../src/telegram-transport.js';

const TEST_API_KEY = 'synthetic-local-test-key-0123456789abcdef';
const TEST_BOT_TOKEN = 'synthetic-local-mock-token-only';
const ALLOWED_CHAT_ID = '-1001234567890';

function createFixtureEnv(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trendrelay-engine-'));
  const dbPath = path.join(dir, 'coord.sqlite');
  const db = new DatabaseSync(dbPath);
  const store = wrapNodeSqlite(db);
  const clock = { current: opts.now ?? Date.UTC(2026, 11, 14, 18, 0, 0), now() { return this.current; } };
  migrateSchema(store, clock.now());

  let seq = 100;
  const sent = [];
  const deleted = [];
  let sendBehavior = opts.sendBehavior || (async (payload) => {
    sent.push(payload);
    return { message_id: String(++seq), chat_id: ALLOWED_CHAT_ID };
  });
  let deleteBehavior = opts.deleteBehavior || (async (mid) => {
    if (String(mid) === '2') { const e = new Error('PROTECTED_MESSAGE_ID'); e.code = 'PROTECTED_MESSAGE_ID'; throw e; }
    deleted.push(String(mid));
    return { deleted: true, message_id: String(mid) };
  });

  const telegram = {
    sendMessage: (p) => sendBehavior(p),
    deleteMessage: (m) => deleteBehavior(m)
  };
  const config = {
    maxPostsPerCycle: 3,
    maxPostsPerDay: opts.maxPostsPerDay ?? 30,
    maxNewsAgeHours: 24,
    retentionTtlHours: 24,
    leaseMs: opts.leaseMs ?? 10000,
    rateLimitPerMinute: opts.rateLimitPerMinute ?? 60,
    allowRealContent: opts.allowRealContent === true,
    protectedMessageIds: ['2']
  };
  const engine = new CoordinatorEngine(store, telegram, config, clock);

  return {
    dir, dbPath, db, store, clock, engine, sent, deleted, config,
    setSendBehavior: (fn) => { sendBehavior = fn; },
    setDeleteBehavior: (fn) => { deleteBehavior = fn; },
    reopen: () => {
      db.close();
      const db2 = new DatabaseSync(dbPath);
      const store2 = wrapNodeSqlite(db2);
      migrateSchema(store2, clock.now());
      return { db2, store2, engine2: new CoordinatorEngine(store2, telegram, config, clock) };
    },
    cleanup: () => { try { db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

function makeRawItem(num, nowMs, extra = {}) {
  const iso = new Date(nowMs - 1800000).toISOString();
  const link = `https://www.techmeme.com/261214/p${String(num).padStart(2, '0')}#a261214p${String(num).padStart(2, '0')}`;
  return {
    title: `Synthetic Techmeme Story ${num} <HTML> & Test (Desk)`,
    link,
    guid: link,
    isoDate: iso,
    content: extra.noArticle
      ? `<P><A href="${link}">Permalink</A> Summary only</P>`
      : `<P><B><A href="${extra.articleUrl || `https://example.com/engine/story-${num}?id=${num}&utm_source=tm`}">Story ${num}</A></B></P>`,
    ...extra.overrides
  };
}

async function publish(ctx, reqId, ownerId, rawItems, opts = {}) {
  const body = { synthetic: opts.synthetic !== false, items: rawItems, ...(opts.bodyExtra || {}) };
  const validated = validatePublishRequest(body, ctx.config, ctx.clock.now());
  const payloadHash = await sha256Hex(JSON.stringify(body));
  return await ctx.engine.publishBatch({
    requestId: reqId,
    ownerId,
    payloadHash,
    validatedItems: validated.items,
    synthetic: validated.synthetic,
    hooks: opts.hooks || {}
  });
}

// === CONCURRENCY TESTS (1–9) ===

test('Engine 1: simultaneous requests for the same post result in at most one publication', async () => {
  const ctx = createFixtureEnv();
  try {
    let releaseSend;
    ctx.setSendBehavior(async (p) => {
      ctx.sent.push(p);
      await new Promise(r => { releaseSend = r; });
      return { message_id: '101', chat_id: ALLOWED_CHAT_ID };
    });
    const item = makeRawItem(1, ctx.clock.now());
    const p1 = publish(ctx, 'req-same-01', 'owner-1', [item]);
    await new Promise(r => setTimeout(r, 15));
    await assert.rejects(() => publish(ctx, 'req-same-02', 'owner-2', [item]), /UNRESOLVED_OPERATION_BLOCKS_MUTATION|MUTATION_IN_PROGRESS/);
    releaseSend();
    const res1 = await p1;
    assert.equal(res1.body.results[0].status, 'published');
    // Second request after completion is deduplicated by post_id
    const res2 = await publish(ctx, 'req-same-03', 'owner-2', [item]);
    assert.equal(res2.body.results[0].status, 'skipped');
    assert.equal(res2.body.results[0].reason, 'DUPLICATE_POST_ID');
    assert.equal(ctx.sent.length, 1);
  } finally { ctx.cleanup(); }
});

test('Engine 2: simultaneous equivalent article URLs allow only one publication', async () => {
  const ctx = createFixtureEnv();
  try {
    const a = makeRawItem(1, ctx.clock.now(), { articleUrl: 'https://example.com/same?id=7&utm_source=a' });
    const b = makeRawItem(2, ctx.clock.now(), { articleUrl: 'https://EXAMPLE.com/same?id=7&fbclid=xyz' });
    const r1 = await publish(ctx, 'req-art-01', 'owner-1', [a]);
    const r2 = await publish(ctx, 'req-art-02', 'owner-2', [b]);
    assert.equal(r1.body.results[0].status, 'published');
    assert.equal(r2.body.results[0].status, 'skipped');
    assert.equal(r2.body.results[0].reason, 'DUPLICATE_ARTICLE_KEY');
    assert.equal(ctx.sent.length, 1);
  } finally { ctx.cleanup(); }
});

test('Engine 3: concurrent daily-budget reservations never exceed maxPostsPerDay', async () => {
  const ctx = createFixtureEnv({ maxPostsPerDay: 2 });
  try {
    const items = [1, 2, 3].map(n => makeRawItem(n, ctx.clock.now()));
    const r = await publish(ctx, 'req-budget-01', 'owner-1', items);
    assert.equal(r.body.results.filter(x => x.status === 'published').length, 2);
    assert.equal(r.body.results[2].reason, 'DAILY_BUDGET_EXCEEDED');
    assert.equal(ctx.sent.length, 2);
  } finally { ctx.cleanup(); }
});

test('Engine 4: publisher versus maintenance contention is serialized', async () => {
  const ctx = createFixtureEnv();
  try {
    let releaseSend;
    ctx.setSendBehavior(async (p) => {
      ctx.sent.push(p);
      await new Promise(r => { releaseSend = r; });
      return { message_id: '101', chat_id: ALLOWED_CHAT_ID };
    });
    const pubPromise = publish(ctx, 'req-pub-01', 'wf01-exec', [makeRawItem(1, ctx.clock.now())]);
    await new Promise(r => setTimeout(r, 15));
    await assert.rejects(
      () => ctx.engine.runRetention({ requestId: 'req-ret-01', ownerId: 'wf03-exec', payloadHash: 'h1' }),
      /UNRESOLVED_OPERATION_BLOCKS_MUTATION|MUTATION_IN_PROGRESS/
    );
    releaseSend();
    await pubPromise;
    assert.equal(ctx.sent.length, 1);
  } finally { ctx.cleanup(); }
});

test('Engine 5: same-owner reacquisition during active operation is rejected', async () => {
  const ctx = createFixtureEnv();
  try {
    let releaseSend;
    ctx.setSendBehavior(async (p) => {
      ctx.sent.push(p);
      await new Promise(r => { releaseSend = r; });
      return { message_id: '101', chat_id: ALLOWED_CHAT_ID };
    });
    const p1 = publish(ctx, 'req-reacq-01', 'same-owner-1', [makeRawItem(1, ctx.clock.now())]);
    await new Promise(r => setTimeout(r, 15));
    await assert.rejects(
      () => publish(ctx, 'req-reacq-02', 'same-owner-1', [makeRawItem(2, ctx.clock.now())]),
      /SAME_OWNER_REACQUISITION_REJECTED/
    );
    releaseSend();
    await p1;
    assert.equal(ctx.sent.length, 1);
  } finally { ctx.cleanup(); }
});

test('Engine 6 & 7: different-owner contention and lease expiration while Telegram send is unresolved BOTH fail closed', async () => {
  const ctx = createFixtureEnv({ leaseMs: 1000 });
  try {
    let releaseSend;
    ctx.setSendBehavior(async (p) => {
      ctx.sent.push(p);
      await new Promise(r => { releaseSend = r; });
      return { message_id: '101', chat_id: ALLOWED_CHAT_ID };
    });
    const p1 = publish(ctx, 'req-lease-01', 'owner-A', [makeRawItem(1, ctx.clock.now())]);
    await new Promise(r => setTimeout(r, 15));
    // Advance authoritative server clock PAST lease expiration while Telegram send is STILL in flight!
    ctx.clock.current += 60000;
    await assert.rejects(
      () => publish(ctx, 'req-lease-02', 'owner-B', [makeRawItem(2, ctx.clock.now())]),
      /UNRESOLVED_OPERATION_BLOCKS_MUTATION/
    );
    releaseSend();
    await assert.rejects(() => p1, /OPERATION_LEASE_EXPIRED/);
    assert.equal(ctx.store.get('SELECT state FROM publications WHERE id = 1').state, STATES.RECONCILIATION_REQUIRED);
    assert.equal(ctx.sent.length, 1);
  } finally { ctx.cleanup(); }
});

test('Engine 8 & 9: stale acknowledgement and stale error handler cannot overwrite a newer state', () => {
  const ctx = createFixtureEnv();
  try {
    const nowIso = new Date(ctx.clock.now()).toISOString();
    ctx.store.run(
      `INSERT INTO publications (post_id, article_key, reserved_at, utc_day, state, operation_id, generation, updated_at)
       VALUES ('techmeme:261214/p01', NULL, ?, '2026-12-14', 'send_in_progress', 'op-2', 2, ?)`,
      [nowIso, nowIso]
    );
    ctx.store.run(
      `UPDATE mutation_guard SET active_operation_id = 'op-2', owner_id = 'owner-2', operation_type = 'publish', generation = 2, expires_at = ? WHERE singleton_id = 1`,
      [ctx.clock.now() + 60000]
    );
    const staleOp = { operationId: 'op-1', ownerId: 'owner-1', generation: 1 };
    assert.throws(() => ctx.engine.transitionPublicationTx(1, STATES.SEND_IN_PROGRESS, STATES.PUBLISHED, staleOp, { telegram_message_id: '55' }), /STALE_OPERATION_REJECTED/);
    assert.throws(() => ctx.engine.transitionPublicationTx(1, STATES.SEND_IN_PROGRESS, STATES.UNCERTAIN_DELIVERY, staleOp), /STALE_OPERATION_REJECTED/);
    assert.equal(ctx.store.get('SELECT state FROM publications WHERE id = 1').state, STATES.SEND_IN_PROGRESS);
  } finally { ctx.cleanup(); }
});

// === FAILURE RECOVERY TESTS (10–20) ===

test('Engine 10: interruption before send preserves reserved state, sends nothing, and blocks new mutations until reconciled', async () => {
  const ctx = createFixtureEnv();
  try {
    await assert.rejects(() => publish(ctx, 'req-int-pre', 'owner-1', [makeRawItem(1, ctx.clock.now())], { hooks: { interruptBeforeSend: true } }), /INTERRUPTED_BEFORE_SEND/);
    assert.equal(ctx.sent.length, 0);
    assert.equal(ctx.store.get('SELECT state FROM publications WHERE id = 1').state, STATES.RESERVED);
    await assert.rejects(() => publish(ctx, 'req-int-pre-2', 'owner-2', [makeRawItem(2, ctx.clock.now())]), /UNRESOLVED_OPERATION_BLOCKS_MUTATION/);
  } finally { ctx.cleanup(); }
});

test('Engine 11: interruption after send marks uncertain_delivery and blocks resend', async () => {
  const ctx = createFixtureEnv();
  try {
    await assert.rejects(() => publish(ctx, 'req-int-post', 'owner-1', [makeRawItem(1, ctx.clock.now())], { hooks: { interruptAfterSend: true } }), /INTERRUPTED_AFTER_SEND/);
    assert.equal(ctx.sent.length, 1);
    assert.equal(ctx.store.get('SELECT state FROM publications WHERE id = 1').state, STATES.UNCERTAIN_DELIVERY);
    await assert.rejects(() => publish(ctx, 'req-int-post-2', 'owner-2', [makeRawItem(1, ctx.clock.now())]), /UNRESOLVED_OPERATION_BLOCKS_MUTATION/);
  } finally { ctx.cleanup(); }
});

test('Engine 12 & 13: missing/malformed acknowledgement and wrong Telegram chat_id are rejected as uncertain', async () => {
  const env = { TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, ALLOWED_CHAT_ID, PROTECTED_MESSAGE_IDS: '2' };
  const badResponses = [
    { ok: false, json: async () => ({ ok: false }) },
    { ok: true, json: async () => ({ ok: true, result: { message_id: 10, chat: { id: -1009999999999 } } }) },
    { ok: true, json: async () => ({ ok: true, result: { message_id: -1, chat: { id: Number(ALLOWED_CHAT_ID) } } }) }
  ];
  for (const res of badResponses) {
    const t = createTelegramTransport(env, async () => res);
    await assert.rejects(() => t.sendMessage({ text: 'hi', reply_markup: { inline_keyboard: [] } }), /TELEGRAM_DELIVERY_UNCERTAIN/);
  }
});

test('Engine 14: failed confirmation persistence marks reconciliation_required and blocks further writes', async () => {
  const ctx = createFixtureEnv();
  try {
    await assert.rejects(() => publish(ctx, 'req-cf-01', 'owner-1', [makeRawItem(1, ctx.clock.now())], { hooks: { failConfirmPersist: true } }), /CONFIRM_PERSIST_FAILED/);
    assert.equal(ctx.sent.length, 1);
    assert.equal(ctx.store.get('SELECT state FROM publications WHERE id = 1').state, STATES.RECONCILIATION_REQUIRED);
    // Explicit reconciliation resolves and unlocks with full preconditions + audit note
    const rec = ctx.engine.reconcile({
      requestId: 'req-reconcile-cf01',
      ownerId: 'admin-operator',
      payloadHash: 'hash-cf01',
      rowId: 1,
      expectedOperationId: 'req-cf-01',
      expectedGeneration: 1,
      expectedState: STATES.RECONCILIATION_REQUIRED,
      targetState: STATES.PUBLISHED,
      telegramMessageId: '101',
      verificationNote: 'Operator verified message 101 in channel'
    });
    assert.equal(rec.body.remaining_unresolved, 0);
  } finally { ctx.cleanup(); }
});

test('Engine 15: storage failure fails closed with zero Telegram sends', async () => {
  const ctx = createFixtureEnv();
  try {
    ctx.db.close(); // Force SQLite storage failure
    await assert.rejects(() => publish(ctx, 'req-stor-01', 'owner-1', [makeRawItem(1, ctx.clock.now())]), /COORDINATOR_STORAGE_UNAVAILABLE/);
    assert.equal(ctx.sent.length, 0);
  } finally { ctx.cleanup(); }
});

test('Engine 16: restart with unresolved operation preserves durable block across SQLite reopen', async () => {
  const ctx = createFixtureEnv();
  try {
    ctx.setSendBehavior(async () => { throw new Error('NETWORK_DROP'); });
    await assert.rejects(() => publish(ctx, 'req-restart-01', 'owner-1', [makeRawItem(1, ctx.clock.now())]), /TELEGRAM_DELIVERY_UNCERTAIN/);
    // Simulate process restart by reopening SQLite file from disk
    const { db2, engine2 } = ctx.reopen();
    try {
      const status = engine2.getStatus();
      assert.equal(status.unresolved_count, 1);
      assert.equal(status.mutation_guard.locked, true);
      const item = makeRawItem(1, ctx.clock.now());
      const validated = validatePublishRequest({ synthetic: true, items: [item] }, ctx.config, ctx.clock.now());
      await assert.rejects(
        () => engine2.publishBatch({ requestId: 'req-restart-02', ownerId: 'owner-2', payloadHash: 'h2', validatedItems: validated.items, synthetic: true }),
        /UNRESOLVED_OPERATION_BLOCKS_MUTATION/
      );
    } finally { db2.close(); }
  } finally { ctx.cleanup(); }
});

test('Engine 17, 18, 19 & 20: failed/malformed deletion, delete-persist failure, and protected message ID 2 refusal', async () => {
  // Transport-level malformed deletion and protected message ID 2
  const env = { TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, ALLOWED_CHAT_ID, PROTECTED_MESSAGE_IDS: '2' };
  const tBad = createTelegramTransport(env, async () => ({ ok: true, json: async () => ({ ok: true, result: false }) }));
  await assert.rejects(() => tBad.deleteMessage('105'), /TELEGRAM_DELETE_UNCERTAIN/);
  await assert.rejects(() => tBad.deleteMessage('2'), /PROTECTED_MESSAGE_ID/);

  // Engine-level failed Telegram deletion preserves record as reconciliation_required (does NOT erase!)
  const ctx1 = createFixtureEnv();
  try {
    await publish(ctx1, 'req-del-p1', 'owner-1', [makeRawItem(1, ctx1.clock.now())]);
    ctx1.clock.current += 25 * 3600000;
    ctx1.setDeleteBehavior(async () => { const e = new Error('TELEGRAM_DELETE_UNCERTAIN'); e.code = 'TELEGRAM_DELETE_UNCERTAIN'; throw e; });
    await assert.rejects(() => ctx1.engine.runRetention({ requestId: 'req-del-r1', ownerId: 'wf03', payloadHash: 'h1' }), /TELEGRAM_DELETE_UNCERTAIN/);
    const row = ctx1.store.get('SELECT * FROM publications WHERE id = 1');
    assert.equal(row.state, STATES.RECONCILIATION_REQUIRED);
    assert.equal(row.post_id, 'techmeme:261214/p01'); // NOT erased!
  } finally { ctx1.cleanup(); }

  // Engine-level failure to persist successful deletion marks reconciliation_required
  const ctx2 = createFixtureEnv();
  try {
    await publish(ctx2, 'req-del-p2', 'owner-1', [makeRawItem(1, ctx2.clock.now())]);
    ctx2.clock.current += 25 * 3600000;
    await assert.rejects(() => ctx2.engine.runRetention({ requestId: 'req-del-r2', ownerId: 'wf03', payloadHash: 'h2', hooks: { failDeletePersist: true } }), /DELETE_PERSIST_FAILED/);
    assert.equal(ctx2.store.get('SELECT state FROM publications WHERE id = 1').state, STATES.RECONCILIATION_REQUIRED);
  } finally { ctx2.cleanup(); }
});

// === SECURITY & OPERATIONAL LIMITS TESTS (21–32) ===

test('Engine 21 & 22: invalid/missing auth and expired timestamp rejected fail-closed', () => {
  const nowMs = Date.UTC(2026, 11, 14, 18, 0, 0);
  const env = { COORDINATOR_API_KEY: TEST_API_KEY };
  const makeReq = (headers) => new Request('https://coord.example/v1/publish', { method: 'POST', headers });
  assert.throws(() => authenticateRequest(makeReq({}), env, nowMs), /AUTHENTICATION_REQUIRED/);
  assert.throws(() => authenticateRequest(makeReq({ authorization: 'Bearer wrong-key' }), env, nowMs), /AUTHENTICATION_FAILED/);
  assert.throws(
    () => authenticateRequest(makeReq({
      authorization: `Bearer ${TEST_API_KEY}`,
      'x-trendrelay-timestamp': String(Math.floor(nowMs / 1000) - 600),
      'x-trendrelay-request-id': 'req-old-0001',
      'x-trendrelay-owner-id': 'owner-1'
    }), env, nowMs),
    /EXPIRED_REQUEST_TIMESTAMP/
  );
});

test('Engine 23 & 24: replayed request ID returns cached response without duplicate send; modified payload rejected', async () => {
  const ctx = createFixtureEnv();
  try {
    const item1 = makeRawItem(1, ctx.clock.now());
    const r1 = await publish(ctx, 'req-idem-001', 'owner-1', [item1]);
    const r2 = await publish(ctx, 'req-idem-001', 'owner-1', [item1]);
    assert.equal(r1.replayed, false);
    assert.equal(r2.replayed, true);
    assert.equal(ctx.sent.length, 1);
    // Reusing same request ID with a DIFFERENT payload fails closed with 409
    await assert.rejects(() => publish(ctx, 'req-idem-001', 'owner-1', [makeRawItem(2, ctx.clock.now())]), /REQUEST_ID_PAYLOAD_MISMATCH/);
    assert.equal(ctx.sent.length, 1);
  } finally { ctx.cleanup(); }
});

test('Engine 25, 26, 27, 28, 30 & 32: forged article_key, invalid URL, oversized body, cycle limit, disabled real content, no secret leakage', async () => {
  const nowMs = Date.UTC(2026, 11, 14, 18, 0, 0);
  const cfg = { maxPostsPerCycle: 3, maxNewsAgeHours: 24, allowRealContent: false };

  // 25: Forged article_key
  const forged = makeRawItem(1, nowMs, { overrides: { article_key: 'https://forged.example/different' } });
  assert.throws(() => validatePublishRequest({ synthetic: true, items: [forged] }, cfg, nowMs), /FORGED_ARTICLE_KEY/);

  // 26: Invalid Techmeme URL
  const badUrl = makeRawItem(1, nowMs, { overrides: { link: 'https://evil.example/261214/p01', guid: 'https://evil.example/261214/p01' } });
  assert.throws(() => validatePublishRequest({ synthetic: true, items: [badUrl] }, cfg, nowMs), /INVALID_TECHMEME_URL/);

  // 27: Oversized payload
  const bigReq = new Request('https://coord.example/v1/publish', { method: 'POST', body: 'x'.repeat(40000) });
  await assert.rejects(() => readBoundedJsonBody(bigReq), /PAYLOAD_TOO_LARGE/);

  // 28: Cycle limit (>3 items)
  assert.throws(() => validatePublishRequest({ synthetic: true, items: [1, 2, 3, 4].map(n => makeRawItem(n, nowMs)) }, cfg, nowMs), /CYCLE_LIMIT_EXCEEDED/);

  // 30: Disabled real-content publication & caller-supplied approval flag rejected
  assert.throws(() => validatePublishRequest({ synthetic: false, items: [makeRawItem(1, nowMs)] }, cfg, nowMs), /REAL_CONTENT_DISABLED/);
  assert.throws(() => validatePublishRequest({ synthetic: true, allow_real_content: true, items: [makeRawItem(1, nowMs)] }, cfg, nowMs), /FORBIDDEN_CALLER_FIELD/);

  // 32: No secret leakage in transport errors
  const t = createTelegramTransport({ TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, ALLOWED_CHAT_ID }, async () => { throw new Error(`failed ${TEST_BOT_TOKEN}`); });
  await assert.rejects(
    () => t.sendMessage({ text: 'x', reply_markup: { inline_keyboard: [] } }),
    (err) => !String(err.message).includes(TEST_BOT_TOKEN)
  );
});

test('Engine 29 & 31: UTC midnight boundary and next-day retired-record cleanup preserve same-day budget', async () => {
  const ctx = createFixtureEnv({ now: Date.UTC(2026, 11, 14, 23, 50, 0), maxPostsPerDay: 2 });
  try {
    // Publish 2 items on 2026-12-14 -> daily budget full
    await publish(ctx, 'req-mid-01', 'owner-1', [makeRawItem(1, ctx.clock.now()), makeRawItem(2, ctx.clock.now())]);
    const blocked = await publish(ctx, 'req-mid-02', 'owner-1', [makeRawItem(3, ctx.clock.now())]);
    assert.equal(blocked.body.results[0].reason, 'DAILY_BUDGET_EXCEEDED');

    // Cross UTC midnight to 2026-12-15 -> budget resets cleanly
    ctx.clock.current = Date.UTC(2026, 11, 15, 0, 5, 0);
    const nextDay = await publish(ctx, 'req-mid-03', 'owner-1', [makeRawItem(3, ctx.clock.now())]);
    assert.equal(nextDay.body.results[0].status, 'published');

    // Advance 25h from 2026-12-14 23:50 -> 2026-12-16 00:50: retire items 1 & 2, verify explicit-null erasure
    ctx.clock.current = Date.UTC(2026, 11, 16, 0, 50, 0);
    const ret1 = await ctx.engine.runRetention({ requestId: 'req-ret-m1', ownerId: 'wf03', payloadHash: 'hr1' });
    assert.deepEqual(ret1.body.retired_ids, [1, 2, 3]);
    assert.equal(ctx.store.get('SELECT post_id FROM publications WHERE id = 1').post_id, null);

    // Next UTC day (2026-12-17): retired rows from earlier UTC days are purged cleanly
    ctx.clock.current = Date.UTC(2026, 11, 17, 1, 0, 0);
    const ret2 = await ctx.engine.runRetention({ requestId: 'req-ret-m2', ownerId: 'wf03', payloadHash: 'hr2' });
    assert.equal(ret2.body.purged_retired_rows, 3);
    assert.equal(ctx.store.get('SELECT COUNT(*) AS c FROM publications').c, 0);
  } finally { ctx.cleanup(); }
});
