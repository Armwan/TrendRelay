'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

require('../scripts/build-workflows');
const loadWf = name => JSON.parse(fs.readFileSync(path.join(__dirname, '../workflows', name), 'utf8'));

test('Isolation: WF-01, WF-03, WF-04 contain zero direct Telegram mutation nodes, zero retries, and sanitized error handling', () => {
  const wf01 = loadWf('news-publisher.json');
  const wf02 = loadWf('error-handler.json');
  const wf03 = loadWf('retention-maintenance.json');
  const wf04 = loadWf('telegram-smoke-test.json');

  for (const wf of [wf01, wf03, wf04]) {
    assert(!wf.nodes.some(n => n.type === 'n8n-nodes-base.telegram'), `${wf.name} must not contain Telegram nodes`);
    assert(!wf.nodes.some(n => n.type === 'n8n-nodes-base.dataTable'), `${wf.name} must not mutate legacy Data Tables`);
    const httpNodes = wf.nodes.filter(n => n.type === 'n8n-nodes-base.httpRequest');
    assert.equal(httpNodes.length, 1);
    assert.equal(httpNodes[0].retryOnFail, false);
    assert.equal(httpNodes[0].parameters.authentication, 'genericCredentialType');
    assert.equal(httpNodes[0].parameters.genericAuthType, 'httpHeaderAuth');
    assert.equal(httpNodes[0].parameters.options.timeout, 15000);
    assert.equal(httpNodes[0].parameters.options.redirect.redirect.followRedirects, false);
    assert(!httpNodes[0].credentials, 'Exported workflow must not embed credentials');
  }

  // WF-02 operational alert remains disabled
  const alert = wf02.nodes.find(n => n.name === 'Operational Alert');
  assert.equal(alert.disabled, true);
});

test('Isolation: WF-01 and WF-03 Coordinator response validators reject 409/429/5xx and uncertain payloads without leaking details', () => {
  const wf01 = loadWf('news-publisher.json');
  const wf03 = loadWf('retention-maintenance.json');
  const v1 = wf01.nodes.find(n => n.name === 'Validate Coordinator Response').parameters.jsCode;
  const v3 = wf03.nodes.find(n => n.name === 'Validate Retention Response').parameters.jsCode;

  const run = (code, json) => vm.runInNewContext('(function(){' + code + '})()', { $input: { first: () => ({ json }) } });

  assert.equal(run(v1, { ok: true, operation_id: 'op1', results: [{ status: 'published' }, { status: 'skipped' }] })[0].json.published, 1);
  assert.throws(() => run(v1, { error: 'UNRESOLVED_OPERATION_BLOCKS_MUTATION' }), /UNRESOLVED_OPERATION_BLOCKS_MUTATION/);
  assert.throws(() => run(v1, { error: 'RATE_LIMIT_EXCEEDED' }), /RATE_LIMIT_EXCEEDED/);
  assert.throws(() => run(v1, { raw: '<html>502 secret-token</html>' }), /COORDINATOR_PUBLISH_UNCERTAIN/);

  assert.equal(run(v3, { ok: true, operation_id: 'op3', purged_retired_rows: 1, retired_ids: [4] })[0].json.retired_count, 1);
  assert.throws(() => run(v3, { error: 'TELEGRAM_DELETE_UNCERTAIN' }), /TELEGRAM_DELETE_UNCERTAIN/);
  assert.throws(() => run(v3, null), /COORDINATOR_RETENTION_UNCERTAIN/);
});

test('WF-02 Sanitized Alert throttles within 1 hour, strips unsafe execution_id characters, and never leaks upstream errors', () => {
  const wf02 = loadWf('error-handler.json');
  const alertCode = wf02.nodes.find(n => n.name === 'Sanitized Alert').parameters.jsCode;
  const staticData = {};
  let now = Date.UTC(2026, 11, 15, 10, 0, 0);

  const runAlert = (input) => vm.runInNewContext('(function(){' + alertCode + '})()', {
    $input: { first: () => ({ json: input }) },
    $getWorkflowStaticData: () => staticData,
    Date: Object.assign(function (...a) { return new Date(...a); }, { now: () => now })
  });

  // 1st failure emits sanitized incident without leaking upstream error/stack payload
  const upstreamErr = 'upstream internal stack trace: sensitive-payload-do-not-leak';
  const first = runAlert({
    execution: { id: 'exec-42; DROP TABLE incidents; ' + 'x'.repeat(100) },
    error: { message: upstreamErr, stack: upstreamErr }
  });
  assert.equal(first.length, 1);
  assert.equal(first[0].json.execution_id.length, 80);
  assert.match(first[0].json.execution_id, /^[a-zA-Z0-9_-]+$/);
  assert(!JSON.stringify(first[0].json).includes('sensitive-payload'));
  assert(!JSON.stringify(first[0].json).includes('DROP TABLE'));
  assert.match(first[0].json.text, /delivery reconciliation before retry/i);

  // 2nd failure inside 1-hour window is throttled
  now += 3599000;
  assert.equal(runAlert({ execution: { id: 'exec-43' } }).length, 0);

  // 3rd failure at/after 1-hour window emits cleanly again
  now += 1000;
  const third = runAlert({ execution: { id: 'exec-44' } });
  assert.equal(third.length, 1);
  assert.equal(third[0].json.execution_id, 'exec-44');
});

test('WF-01 Synthetic Preview executes cleanly in sandbox without URL or require globals and renders both button layouts', () => {
  const wf01 = loadWf('news-publisher.json');
  const cfg = require('../config/techmeme.example.json');
  const previewCode = wf01.nodes.find(n => n.name === 'Synthetic Preview').parameters.jsCode;

  // Deliberately omit URL and require globals to match strict n8n sandbox runtime
  const out = vm.runInNewContext('(function(){' + previewCode + '})()', {
    $input: { first: () => ({ json: cfg }) },
    Date
  });

  assert.equal(out.length, 2);
  for (const item of out) {
    assert.equal(item.json.parse_mode, 'HTML');
    assert.equal(item.json.disable_web_page_preview, true);
    assert.match(item.json.text, /SYNTHETIC TEST — NOT REAL NEWS/);
    assert.match(item.json.text, /<b>/);
    assert.match(item.json.text, /IRST \(Asia\/Tehran\)/);
  }
  // Layout A (2 buttons: Read Original Article + View on Techmeme) and Layout B (1 button: View on Techmeme)
  assert.equal(out[0].json.reply_markup.inline_keyboard.length, 2);
  assert.equal(out[0].json.reply_markup.inline_keyboard[0][0].text, 'Read Original Article');
  assert.equal(out[0].json.reply_markup.inline_keyboard[1][0].text, 'View on Techmeme');
  assert.equal(out[1].json.reply_markup.inline_keyboard.length, 1);
  assert.equal(out[1].json.reply_markup.inline_keyboard[0][0].text, 'View on Techmeme');
});
