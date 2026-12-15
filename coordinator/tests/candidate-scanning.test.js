import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { wrapNodeSqlite, migrateSchema } from '../src/storage.js';
import { CoordinatorEngine } from '../src/state-machine.js';
import { validatePublishRequest } from '../src/validation.js';
import { sha256Hex } from '../src/authentication.js';

const ALLOWED_CHAT_ID = '-1001234567890';
const OPERATING_WINDOW = {
  mode: 'personal_private_non_commercial',
  startUtc: '2026-01-01T00:00:00.000Z',
  publishEndUtc: '2026-12-31T00:00:00.000Z',
  maintenanceEndUtc: '2027-01-02T00:00:00.000Z',
  startMs: Date.parse('2026-01-01T00:00:00.000Z'),
  publishEndMs: Date.parse('2026-12-31T00:00:00.000Z'),
  maintenanceEndMs: Date.parse('2027-01-02T00:00:00.000Z')
};

function createTestCtx(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-hf1-'));
  const db = new DatabaseSync(path.join(dir, 'coord.sqlite'));
  const store = wrapNodeSqlite(db);
  let nowMs = overrides.nowMs ?? Date.parse('2026-12-15T08:00:00.000Z');
  const clock = { now: () => nowMs, advance: (ms) => { nowMs += ms; } };
  migrateSchema(store, nowMs);

  let nextMsgId = 100;
  const sent = [];
  let sendBehavior = async (payload, item) => {
    sent.push({ payload, item });
    return { message_id: String(++nextMsgId), chat_id: ALLOWED_CHAT_ID };
  };

  const telegram = {
    sendMessage: (payload, item) => sendBehavior(payload, item),
    deleteMessage: async () => ({ deleted: true })
  };

  const cfg = {
    maxPostsPerCycle: 3,
    maxCandidatesPerRequest: 25,
    maxPostsPerDay: 30,
    maxNewsAgeHours: 24,
    retentionTtlHours: 24,
    allowRealContent: true,
    strictSyntheticManifest: true,
    operatingWindow: OPERATING_WINDOW,
    transportMode: 'production_telegram',
    ...overrides
  };

  const engine = new CoordinatorEngine(store, telegram, cfg, clock);
  return {
    cfg,
    engine,
    clock,
    sent,
    setSendBehavior: (fn) => { sendBehavior = fn; },
    cleanup: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

function makeRealCandidate(n, nowMs, { minutesAgo = n * 5, articleUrl, postNum = n } = {}) {
  const iso = new Date(nowMs - minutesAgo * 60000).toISOString();
  const url = articleUrl === undefined ? `https://news.example/story-${n}` : articleUrl;
  return {
    title: `Real Story ${n} Headline (Publisher${n})`,
    link: `https://www.techmeme.com/261215/p${postNum}#a261215p${postNum}`,
    guid: `https://www.techmeme.com/261215/p${postNum}#a261215p${postNum}`,
    isoDate: iso,
    article_url: url
  };
}

async function runPublish(ctx, requestId, ownerId, items, { rssItemsFetched = items.length } = {}) {
  const body = { synthetic: false, rss_items_fetched: rssItemsFetched, items };
  const validated = validatePublishRequest(body, ctx.cfg, ctx.clock.now());
  const payloadHash = await sha256Hex(JSON.stringify(body));
  return ctx.engine.publishBatch({
    requestId,
    ownerId,
    payloadHash,
    validatedItems: validated.items,
    synthetic: validated.synthetic
  });
}

test('Candidate scanning 1: first three candidates are duplicates followed by unpublished candidates -> publishes exactly 3 new items', async () => {
  const ctx = createTestCtx();
  try {
    const now = ctx.clock.now();
    const initial3 = [1, 2, 3].map(n => makeRealCandidate(n, now));
    const r1 = await runPublish(ctx, 'hf1-req-001', 'wf01-1', initial3);
    assert.equal(r1.body.new_publications, 3);
    assert.deepEqual(r1.body.telegram_message_ids, ['101', '102', '103']);
    assert.equal(r1.body.remaining_daily_budget, 27);

    // Feed now has same 3 top items plus 5 older unpublished items below them
    const fullFeed = [1, 2, 3, 4, 5, 6, 7, 8].map(n => makeRealCandidate(n, now));
    const r2 = await runPublish(ctx, 'hf1-req-002', 'wf01-2', fullFeed);
    assert.equal(r2.httpStatus, 200);
    assert.equal(r2.body.eligible_candidates, 8);
    assert.equal(r2.body.duplicate_candidates, 3);
    assert.equal(r2.body.new_publications, 3);
    assert.deepEqual(r2.body.telegram_message_ids, ['104', '105', '106']);
    assert.equal(r2.body.stop_reason, 'CYCLE_CAP_REACHED');
    assert.equal(r2.body.remaining_daily_budget, 24);
    assert.equal(ctx.sent.length, 6);
    assert.deepEqual(
      r2.body.results.filter(x => x.status === 'published').map(x => x.post_id),
      ['techmeme:261215/p4', 'techmeme:261215/p5', 'techmeme:261215/p6']
    );
  } finally { ctx.cleanup(); }
});

test('Candidate scanning 2: all candidates are duplicates -> zero publications', async () => {
  const ctx = createTestCtx();
  try {
    const now = ctx.clock.now();
    const items = [1, 2, 3].map(n => makeRealCandidate(n, now));
    await runPublish(ctx, 'hf1-dup-001', 'wf01-1', items);
    const r2 = await runPublish(ctx, 'hf1-dup-002', 'wf01-2', items);
    assert.equal(r2.body.new_publications, 0);
    assert.equal(r2.body.duplicate_candidates, 3);
    assert.deepEqual(r2.body.telegram_message_ids, []);
    assert.equal(r2.body.stop_reason, 'CANDIDATES_EXHAUSTED');
    assert.equal(r2.body.remaining_daily_budget, 27);
    assert.equal(ctx.sent.length, 3);
  } finally { ctx.cleanup(); }
});

test('Candidate scanning 3 & 4: mixed duplicate post IDs, equivalent article URLs, and intra-batch duplicates', async () => {
  const ctx = createTestCtx();
  try {
    const now = ctx.clock.now();
    // Seed p1 (article /story-1) and p2 (article /story-2)
    await runPublish(ctx, 'hf1-mix-001', 'wf01-1', [
      makeRealCandidate(1, now, { postNum: 1, articleUrl: 'https://news.example/story-1?id=1' }),
      makeRealCandidate(2, now, { postNum: 2, articleUrl: 'https://news.example/story-2?id=2' })
    ]);

    // Next batch contains:
    // - p1 (existing duplicate post_id)
    // - p20 (new post_id, equivalent article_key to story-2 with utm_source & uppercase host)
    // - p3 (new, publishes #1)
    // - p3 again (intra-batch duplicate post_id!)
    // - p30 (intra-batch equivalent article_key to p3!)
    // - p4 (new, publishes #2)
    // - p5 (new, publishes #3)
    // - p6 (new, stopped at cycle cap 3!)
    const batch = [
      makeRealCandidate(1, now, { postNum: 1, minutesAgo: 5, articleUrl: 'https://news.example/story-1?id=1' }),
      makeRealCandidate(20, now, { postNum: 20, minutesAgo: 10, articleUrl: 'https://NEWS.example/story-2?id=2&utm_source=rss' }),
      makeRealCandidate(3, now, { postNum: 3, minutesAgo: 15, articleUrl: 'https://news.example/story-3?x=1' }),
      makeRealCandidate(3, now, { postNum: 3, minutesAgo: 16, articleUrl: 'https://news.example/story-3?x=1' }),
      makeRealCandidate(30, now, { postNum: 30, minutesAgo: 17, articleUrl: 'https://news.example/story-3?x=1&fbclid=abc' }),
      makeRealCandidate(4, now, { postNum: 4, minutesAgo: 20, articleUrl: 'https://news.example/story-4' }),
      makeRealCandidate(5, now, { postNum: 5, minutesAgo: 25, articleUrl: null }),
      makeRealCandidate(6, now, { postNum: 6, minutesAgo: 30, articleUrl: 'https://news.example/story-6' })
    ];

    const r = await runPublish(ctx, 'hf1-mix-002', 'wf01-2', batch);
    assert.equal(r.body.new_publications, 3);
    assert.equal(r.body.duplicate_candidates, 4);
    assert.equal(r.body.stop_reason, 'CYCLE_CAP_REACHED');
    assert.deepEqual(
      r.body.results.filter(x => x.status === 'published').map(x => x.post_id),
      ['techmeme:261215/p3', 'techmeme:261215/p4', 'techmeme:261215/p5']
    );
    assert.equal(r.body.results.filter(x => x.reason === 'DUPLICATE_POST_ID').length, 2);
    assert.equal(r.body.results.filter(x => x.reason === 'DUPLICATE_ARTICLE_KEY').length, 2);
    assert.equal(ctx.sent.length, 5);
  } finally { ctx.cleanup(); }
});

test('Candidate scanning 5: candidate count > 3 accepted up to bounded limit (25), publishes max 3; > 25 fails closed', async () => {
  const ctx = createTestCtx();
  try {
    const now = ctx.clock.now();
    // 15 candidates (typical Techmeme RSS size) -> accepted, publishes max 3
    const fifteen = Array.from({ length: 15 }, (_, i) => makeRealCandidate(i + 1, now));
    const r = await runPublish(ctx, 'hf1-cap-001', 'wf01-1', fifteen);
    assert.equal(r.body.eligible_candidates, 15);
    assert.equal(r.body.new_publications, 3);
    assert.equal(r.body.stop_reason, 'CYCLE_CAP_REACHED');
    assert.equal(ctx.sent.length, 3);

    // 26 candidates exceeds bounded request limit 25 -> rejected fail-closed
    const twentySix = Array.from({ length: 26 }, (_, i) => makeRealCandidate(i + 1, now));
    assert.throws(
      () => validatePublishRequest({ synthetic: false, items: twentySix }, ctx.cfg, now),
      /CANDIDATE_BATCH_LIMIT_EXCEEDED/
    );
  } finally { ctx.cleanup(); }
});

test('Candidate scanning 6 & 7: single remaining daily budget slot publishes 1; exhausted daily budget publishes 0', async () => {
  const ctx = createTestCtx({ maxPostsPerDay: 4 });
  try {
    const now = ctx.clock.now();
    // Use 3 of 4 daily slots
    const r1 = await runPublish(ctx, 'hf1-bud-001', 'wf01-1', [1, 2, 3].map(n => makeRealCandidate(n, now)));
    assert.equal(r1.body.new_publications, 3);
    assert.equal(r1.body.remaining_daily_budget, 1);

    // 1 slot left: scan past 3 duplicates, publish exactly 1 (p4), stop on p5 with DAILY_BUDGET_EXCEEDED
    const r2 = await runPublish(ctx, 'hf1-bud-002', 'wf01-2', [1, 2, 3, 4, 5, 6].map(n => makeRealCandidate(n, now)));
    assert.equal(r2.body.new_publications, 1);
    assert.equal(r2.body.duplicate_candidates, 3);
    assert.equal(r2.body.remaining_daily_budget, 0);
    assert.equal(r2.body.stop_reason, 'DAILY_BUDGET_EXCEEDED');
    assert.equal(ctx.sent.length, 4);

    // Budget exhausted: 0 new publications
    const r3 = await runPublish(ctx, 'hf1-bud-003', 'wf01-3', [5, 6, 7].map(n => makeRealCandidate(n, now)));
    assert.equal(r3.body.new_publications, 0);
    assert.equal(r3.body.remaining_daily_budget, 0);
    assert.equal(r3.body.stop_reason, 'DAILY_BUDGET_EXCEEDED');
    assert.equal(ctx.sent.length, 4);
  } finally { ctx.cleanup(); }
});

test('Candidate scanning 8: uncertain delivery during candidate scanning halts immediately and blocks subsequent mutations', async () => {
  const ctx = createTestCtx();
  try {
    const now = ctx.clock.now();
    let calls = 0;
    ctx.setSendBehavior(async (payload, item) => {
      calls += 1;
      ctx.sent.push({ payload, item });
      if (calls === 2) throw new Error('NETWORK_TIMEOUT_AMBIGUOUS');
      return { message_id: String(200 + calls), chat_id: ALLOWED_CHAT_ID };
    });

    const items = [1, 2, 3, 4, 5].map(n => makeRealCandidate(n, now));
    await assert.rejects(() => runPublish(ctx, 'hf1-unc-001', 'wf01-1', items), /TELEGRAM_DELIVERY_UNCERTAIN/);

    // Only items 1 & 2 attempted; items 3, 4, 5 NEVER sent
    assert.equal(calls, 2);
    const st = ctx.engine.getStatus();
    assert.equal(st.unresolved_count, 1);
    assert.equal(st.mutation_guard.locked, true);
    assert.equal(st.mutation_guard.unresolved_reason, 'TELEGRAM_DELIVERY_UNCERTAIN');

    // Subsequent publisher execution fails closed until reconciled
    await assert.rejects(() => runPublish(ctx, 'hf1-unc-002', 'wf01-2', items), /UNRESOLVED_OPERATION_BLOCKS_MUTATION/);
    assert.equal(calls, 2);
  } finally { ctx.cleanup(); }
});

test('Candidate scanning 9: concurrent publisher executions cannot exceed cycle cap or duplicate items', async () => {
  const ctx = createTestCtx();
  try {
    const now = ctx.clock.now();
    let releaseFirst;
    let firstBlocked = true;
    ctx.setSendBehavior(async (payload, item) => {
      ctx.sent.push({ payload, item });
      if (firstBlocked) {
        firstBlocked = false;
        await new Promise(r => { releaseFirst = r; });
      }
      return { message_id: String(300 + ctx.sent.length), chat_id: ALLOWED_CHAT_ID };
    });

    const feed = [1, 2, 3, 4, 5, 6].map(n => makeRealCandidate(n, now));
    const p1 = runPublish(ctx, 'hf1-conc-001', 'wf01-a', feed);
    await new Promise(r => setTimeout(r, 15));

    // Overlapping second execution fails closed with 409 while first holds mutation guard
    await assert.rejects(
      () => runPublish(ctx, 'hf1-conc-002', 'wf01-b', feed),
      /MUTATION_IN_PROGRESS|UNRESOLVED_OPERATION_BLOCKS_MUTATION/
    );

    releaseFirst();
    const r1 = await p1;
    assert.equal(r1.body.new_publications, 3);
    assert.equal(ctx.sent.length, 3);

    // Subsequent serialized run scans past p1..p3 and publishes p4..p6
    const r2 = await runPublish(ctx, 'hf1-conc-003', 'wf01-b', feed);
    assert.equal(r2.body.new_publications, 3);
    assert.equal(r2.body.duplicate_candidates, 3);
    assert.equal(ctx.sent.length, 6);
  } finally { ctx.cleanup(); }
});

test('Candidate scanning 10: operating-window deadline enforcement remains intact for multi-candidate batches', () => {
  const cfg = {
    maxPostsPerCycle: 3,
    maxCandidatesPerRequest: 25,
    maxNewsAgeHours: 24,
    allowRealContent: true,
    strictSyntheticManifest: true,
    operatingWindow: OPERATING_WINDOW
  };

  // Before start -> rejected
  const beforeStart = OPERATING_WINDOW.startMs - 1000;
  assert.throws(
    () => validatePublishRequest({ synthetic: false, items: [1, 2, 3, 4, 5].map(n => makeRealCandidate(n, beforeStart)) }, cfg, beforeStart),
    /OPERATING_WINDOW_NOT_STARTED/
  );

  // At/after publish deadline -> rejected
  const atCutoff = OPERATING_WINDOW.publishEndMs;
  assert.throws(
    () => validatePublishRequest({ synthetic: false, items: [1, 2, 3, 4, 5].map(n => makeRealCandidate(n, atCutoff)) }, cfg, atCutoff),
    /OPERATING_PUBLISH_WINDOW_EXPIRED/
  );
});
