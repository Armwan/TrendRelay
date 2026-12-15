import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrateSchema } from '../src/storage.js';
import { CoordinatorEngine } from '../src/state-machine.js';
import { formatTechmemeMessage, formatTehranTimestamp, extractTechmemePublisher, validatePublishRequest } from '../src/validation.js';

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

test('Formatting: Coordinator formatter outputs bold headline, Asia/Tehran date without ms, publisher attribution, and strips synthetic banner on real items', () => {
  assert.equal(formatTehranTimestamp(Date.parse('2026-12-15T06:00:59.999Z')), '15 Dec 2026, 09:30 IRST (Asia/Tehran)');
  assert.equal(extractTechmemePublisher('Real Headline (Reporter/Wired)'), 'Wired');
  assert.equal(extractTechmemePublisher('Uncertain Headline (Fictional Demo)'), null);

  const realMsg = formatTechmemeMessage({
    title: 'Real Headline <1> & Notes (Reporter/Wired)',
    article_url: 'https://example.com/wired-story',
    discussion_url: 'https://www.techmeme.com/261215/p05',
    published_at: Date.parse('2026-12-15T06:00:59.999Z')
  }, false);
  assert(!realMsg.text.includes('SYNTHETIC TEST'));
  assert.match(realMsg.text, /^<b>Real Headline &lt;1&gt; &amp; Notes \(Reporter\/Wired\)<\/b>/);
  assert.match(realMsg.text, /📰 Publisher: Wired · via Techmeme/);
  assert.match(realMsg.text, /🕒 Published: 15 Dec 2026, 09:30 IRST \(Asia\/Tehran\)/);
  assert.equal(realMsg.disable_web_page_preview, true);

  const synthMsg = formatTechmemeMessage({
    title: '[DEMO] Synthetic Demo — Test (Fictional Demo)',
    article_url: null,
    discussion_url: 'https://www.techmeme.com/000000/p923',
    published_at: Date.parse('2026-12-15T06:00:00.000Z')
  }, true);
  assert.match(synthMsg.text, /^🧪 SYNTHETIC TEST — NOT REAL NEWS/);
  assert.match(synthMsg.text, /📰 Source: Techmeme/);
});

test('Takedown: audited /v1/admin/takedown deletes recorded real publication after Telegram confirmation, erases source fields, protects ID 2, and audits reason', async () => {
  const store = createMemStore();
  migrateSchema(store, Date.now());
  const deleted = [];
  const telegram = {
    async sendMessage() { return { ok: true, message_id: '77', chat_id: '-1001234567890' }; },
    async deleteMessage(id) { deleted.push(String(id)); return { ok: true, result: true }; }
  };
  const cfg = {
    transportMode: 'production_telegram',
    strictSyntheticManifest: false,
    allowRealContent: true,
    maxPostsPerCycle: 3,
    maxPostsPerDay: 30,
    maxNewsAgeHours: 24,
    retentionTtlHours: 24,
    rateLimitPerMinute: 60,
    protectedMessageIds: new Set(['2'])
  };
  const engine = new CoordinatorEngine(store, telegram, cfg);
  const nowMs = Date.now();
  const validated = validatePublishRequest({
    synthetic: false,
    items: [{
      title: 'Authorized Real Story (Reporter/Example Press)',
      link: 'https://www.techmeme.com/261215/p10#a261215p10',
      guid: 'https://www.techmeme.com/261215/p10#a261215p10',
      isoDate: new Date(nowMs - 600000).toISOString(),
      content: '<P><B><A href="https://example.com/real-story?id=10">Story</A></B></P>'
    }]
  }, cfg, nowMs);

  const pub = await engine.publishBatch({
    requestId: 'td-real-pub-1', ownerId: 'wf01-1', payloadHash: 'h1',
    validatedItems: validated.items, synthetic: false
  });
  assert.equal(pub.httpStatus, 200);
  const rowId = pub.body.results[0].row_id;

  // Protected message ID 2 refused
  await assert.rejects(() => engine.takedownPublication({
    requestId: 'td-td-prot', ownerId: 'admin-1', payloadHash: 'h2',
    rowId, telegramMessageId: '2', reason: 'owner_takedown', verificationNote: 'Cannot delete ID 2'
  }), /PROTECTED_MESSAGE_ID/);

  // Invalid reason refused
  await assert.rejects(() => engine.takedownPublication({
    requestId: 'td-td-bad-reason', ownerId: 'admin-1', payloadHash: 'h3',
    rowId, telegramMessageId: '77', reason: 'arbitrary', verificationNote: 'Bad reason check'
  }), /INVALID_TAKEDOWN_REASON/);

  // Mismatched message ID refused (prevents arbitrary unrecorded deletion)
  await assert.rejects(() => engine.takedownPublication({
    requestId: 'td-td-mismatch', ownerId: 'admin-1', payloadHash: 'h4',
    rowId, telegramMessageId: '999', reason: 'upstream_retraction', verificationNote: 'Wrong message ID'
  }), /MESSAGE_ID_MISMATCH/);

  // Valid audited takedown succeeds, erases source fields, preserves daily budget, and records audit row
  const td = await engine.takedownPublication({
    requestId: 'td-td-ok-1', ownerId: 'admin-1', payloadHash: 'h5',
    rowId, telegramMessageId: '77', reason: 'upstream_retraction', verificationNote: 'Publisher retracted original story; removing.'
  });
  assert.equal(td.httpStatus, 200);
  assert.deepEqual(deleted, ['77']);
  assert.equal(td.body.state, 'retired');

  const row = store.get('SELECT * FROM publications WHERE id = ?', [rowId]);
  assert.equal(row.state, 'retired');
  assert.equal(row.post_id, null);
  assert.equal(row.article_key, null);
  assert.equal(row.telegram_message_id, null);
  assert.ok(row.reserved_at);
  assert.equal(engine.getStatus().daily_budget_used, 1);

  const audit = store.get('SELECT * FROM reconciliation_audit WHERE request_id = ?', ['td-td-ok-1']);
  assert.ok(audit);
  assert.match(audit.verification_note, /^\[upstream_retraction\]/);
});
