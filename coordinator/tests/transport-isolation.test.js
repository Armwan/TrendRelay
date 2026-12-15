import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrateSchema } from '../src/storage.js';
import { CoordinatorEngine } from '../src/state-machine.js';
import { validatePublishRequest } from '../src/validation.js';

function createMemStore() {
  const db = new DatabaseSync(':memory:');
  return {
    exec(sql) { db.exec(sql); },
    get(sql, params = []) { return db.prepare(sql).get(...params) || null; },
    all(sql, params = []) { return db.prepare(sql).all(...params); },
    run(sql, params = []) {
      const r = db.prepare(sql).run(...params);
      return { changes: r.changes, lastInsertRowid: r.lastInsertRowid };
    },
    transactionSync(fn) {
      db.exec('BEGIN IMMEDIATE');
      try { const v = fn(); db.exec('COMMIT'); return v; }
      catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    }
  };
}

test('Isolation: production_telegram blocks /v1/qa/cleanup, supports manifest-scoped admin synthetic deletion with explicit-null erasure, and protects ID 2', async () => {
  const store = createMemStore();
  migrateSchema(store, Date.now());
  const deletedIds = [];
  const telegram = {
    async sendMessage() { return { ok: true, message_id: '55', chat_id: '-1001234567890' }; },
    async deleteMessage(id) { deletedIds.push(String(id)); return { ok: true, result: true }; }
  };
  const cfg = {
    transportMode: 'production_telegram',
    strictSyntheticManifest: true,
    allowRealContent: false,
    maxPostsPerCycle: 3,
    maxPostsPerDay: 30,
    maxNewsAgeHours: 24,
    retentionTtlHours: 24,
    rateLimitPerMinute: 60,
    protectedMessageIds: new Set(['2'])
  };
  const engine = new CoordinatorEngine(store, telegram, cfg);

  // /v1/qa/cleanup MUST be forbidden in production_telegram mode
  assert.throws(() => engine.cleanupCloudQa({
    requestId: 'iso-cln-01', ownerId: 'admin-op', payloadHash: 'h0'
  }), /QA_CLEANUP_NOT_ALLOWED/);

  // Publish authorized manifest item p911
  const nowMs = Date.now();
  const validated = validatePublishRequest({
    synthetic: true,
    items: [{
      title: '[QA] Synthetic Layout A <HTML> & "Quotes" (Desk)',
      link: 'https://www.techmeme.com/000000/p911#a000000p911',
      guid: 'https://www.techmeme.com/000000/p911#a000000p911',
      isoDate: new Date(nowMs - 600000).toISOString(),
      content: '<P><B><A href="https://example.com/qa/story-911?id=911">Story 911</A></B></P>'
    }]
  }, cfg, nowMs);

  const pub = await engine.publishBatch({
    requestId: 'iso-pub-01', ownerId: 'wf04-1', payloadHash: 'h1',
    validatedItems: validated.items, synthetic: true
  });
  assert.equal(pub.httpStatus, 200);
  assert.equal(pub.body.results[0].telegram_message_id, '55');

  // Reject non-manifest post_id
  await assert.rejects(() => engine.deleteSyntheticQaMessage({
    requestId: 'iso-del-bad1', ownerId: 'admin-op', payloadHash: 'h2',
    postId: 'techmeme:261214/p001', telegramMessageId: '55', verificationNote: 'Invalid non-manifest delete'
  }), /UNAUTHORIZED_SYNTHETIC_FIXTURE/);

  // Reject protected message ID 2
  await assert.rejects(() => engine.deleteSyntheticQaMessage({
    requestId: 'iso-del-prot', ownerId: 'admin-op', payloadHash: 'h3',
    postId: 'techmeme:000000/p911', telegramMessageId: '2', verificationNote: 'Protected ID 2'
  }), /PROTECTED_MESSAGE_ID/);

  // Valid manifest-scoped synthetic deletion -> verified deleteMessage BEFORE explicit-null erasure
  const del = await engine.deleteSyntheticQaMessage({
    requestId: 'iso-del-ok01', ownerId: 'admin-op', payloadHash: 'h4',
    postId: 'techmeme:000000/p911', telegramMessageId: '55', verificationNote: 'verified synthetic cleanup'
  });
  assert.equal(del.httpStatus, 200);
  assert.deepEqual(deletedIds, ['55']);

  const row = store.get('SELECT * FROM publications WHERE id = 1');
  assert.equal(row.state, 'retired');
  assert.equal(row.post_id, null);
  assert.equal(row.article_key, null);
  assert.equal(row.telegram_message_id, null);
  assert.equal(row.publication_timestamp, null);
  assert.ok(row.reserved_at, 'reserved_at preserved for UTC daily budget');
  assert.equal(engine.getStatus().daily_budget_used, 1);
  assert.equal(engine.getStatus().unresolved_count, 0);
});
