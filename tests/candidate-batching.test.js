'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

require('../scripts/build-workflows');
const wf01 = JSON.parse(fs.readFileSync(path.join(__dirname, '../workflows/news-publisher.json'), 'utf8'));
const cfg = require('../config/techmeme.example.json');

test('Candidate batching: WF-01 Normalize Filter Prepare Batch forwards up to max_candidates_per_request (25) without pre-dedup 3-item truncation', () => {
  assert.equal(cfg.publishing.max_posts_per_cycle, 3);
  assert.equal(cfg.publishing.max_candidates_per_request, 25);

  const prepNode = wf01.nodes.find(n => n.name === 'Normalize Filter Prepare Batch');
  const now = Date.now();
  const rssItems = Array.from({ length: 15 }, (_, i) => {
    const n = i + 1;
    const iso = new Date(now - n * 600000).toISOString();
    return {
      json: {
        title: `Story ${n} Title (Pub${n})`,
        link: `https://www.techmeme.com/261215/p${n}#a261215p${n}`,
        guid: `https://www.techmeme.com/261215/p${n}#a261215p${n}`,
        isoDate: iso,
        pubDate: iso,
        content: `<P><B><A href="https://example.com/article-${n}">Headline ${n}</A></B></P>`
      }
    };
  });

  const out = vm.runInNewContext('(function(){' + prepNode.parameters.jsCode + '})()', {
    $: (name) => ({ first: () => ({ json: name === 'Source Configuration' ? cfg : {} }) }),
    $input: { all: () => rssItems },
    $execution: { id: 'exec-hf1' }
  });

  assert.equal(out.length, 1);
  assert.equal(out[0].json.rss_items_fetched, 15);
  assert.equal(out[0].json.eligible_candidates, 15);
  assert.equal(out[0].json.sent_candidates, 15);
  assert.equal(out[0].json.body.items.length, 15);
  assert.equal(out[0].json.body.rss_items_fetched, 15);
});

test('Candidate batching: WF-01 Validate Coordinator Response emits sanitized per-cycle operational visibility metrics', () => {
  const valNode = wf01.nodes.find(n => n.name === 'Validate Coordinator Response');
  const out = vm.runInNewContext('(function(){' + valNode.parameters.jsCode + '})()', {
    $: (name) => ({
      first: () => ({
        json: name === 'Normalize Filter Prepare Batch'
          ? { rss_items_fetched: 15, eligible_candidates: 15 }
          : {}
      })
    }),
    $input: {
      first: () => ({
        json: {
          ok: true,
          operation_id: 'wf01-42-1797319999',
          execution_timestamp: '2026-12-15T07:50:00.000Z',
          eligible_candidates: 15,
          duplicate_candidates: 3,
          new_publications: 3,
          telegram_message_ids: ['15', '16', '17'],
          remaining_daily_budget: 24,
          stop_reason: 'CYCLE_CAP_REACHED',
          results: [
            { post_id: 'techmeme:261215/p6', status: 'skipped', reason: 'DUPLICATE_POST_ID' },
            { post_id: 'techmeme:261215/p5', status: 'skipped', reason: 'DUPLICATE_POST_ID' },
            { post_id: 'techmeme:261215/p4', status: 'skipped', reason: 'DUPLICATE_POST_ID' },
            { post_id: 'techmeme:261215/p3', status: 'published', telegram_message_id: '15' },
            { post_id: 'techmeme:261215/p2', status: 'published', telegram_message_id: '16' },
            { post_id: 'techmeme:261215/p1', status: 'published', telegram_message_id: '17' }
          ]
        }
      })
    }
  });

  const v = out[0].json;
  assert.equal(v.ok, true);
  assert.equal(v.rss_items_fetched, 15);
  assert.equal(v.eligible_candidates, 15);
  assert.equal(v.duplicate_candidates, 3);
  assert.equal(v.new_publications, 3);
  assert.equal(v.published, 3);
  assert.deepEqual(v.telegram_message_ids, ['15', '16', '17']);
  assert.equal(v.remaining_daily_budget, 24);
  assert.equal(v.execution_timestamp, '2026-12-15T07:50:00.000Z');
  assert.equal(v.stop_reason, 'CYCLE_CAP_REACHED');
  assert.equal(v.failure_reason, null);
});
