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
