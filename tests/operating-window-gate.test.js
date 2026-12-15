'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const tm = require('../scripts/techmeme-adapter');
const config = require('../config/techmeme.example.json');

const START = '2026-12-15T00:00:00.000Z';
const PUB_END = '2026-12-21T00:00:00.000Z';       // 6-day publish window (144h)
const MAINT_END = '2026-12-22T01:00:00.000Z';     // +25h retention-drain window

const BEFORE = Date.parse('2026-12-14T23:59:59.000Z');
const IN_PUBLISH = Date.parse('2026-12-18T12:00:00.000Z');
const IN_DRAIN = Date.parse('2026-12-21T12:00:00.000Z'); // After publish cutoff, before maintenance cutoff
const AFTER_MAINT = Date.parse(MAINT_END);

function fullConfig(windowOverride) {
  return {
    ...config,
    mode: 'production',
    channel_id: '-1001234567890',
    techmeme_access_approved: true,
    techmeme_redistribution_approved: true,
    deletion_process_verified: true,
    single_writer_verified: true,
    quota_verified: true,
    telegram_verified: true,
    operating_window: windowOverride
  };
}

test('Operating window: production and maintenance gates unconditionally enforce operating_window fail-closed (no enforce bypass)', () => {
  const validWin = {
    enabled: true,
    start_at_utc: START,
    publish_end_at_utc: PUB_END,
    maintenance_end_at_utc: MAINT_END,
    configured_budget_executions: 745,
    safety_margin_percent: 10
  };

  // Default config fails closed
  assert.equal(config.operating_window.enabled, false);
  assert.throws(() => tm.techmemeProductionGate(fullConfig(config.operating_window), IN_PUBLISH), /OPERATING_WINDOW_NOT_ENABLED/);
  assert.throws(() => tm.techmemeMaintenanceGate(fullConfig(config.operating_window), IN_PUBLISH), /OPERATING_WINDOW_NOT_ENABLED/);

  // Missing or explicitly bypassed (enforce: false) operating_window STILL fails closed
  assert.throws(() => tm.techmemeProductionGate(fullConfig(undefined), IN_PUBLISH), /OPERATING_WINDOW_NOT_ENABLED/);
  assert.throws(() => tm.techmemeMaintenanceGate(fullConfig(null), IN_PUBLISH), /OPERATING_WINDOW_NOT_ENABLED/);
  assert.throws(() => tm.techmemeProductionGate(fullConfig({ ...validWin, enabled: false, enforce: false }), IN_PUBLISH), /OPERATING_WINDOW_NOT_ENABLED/);
  assert.throws(() => tm.techmemeMaintenanceGate(fullConfig({ ...validWin, enabled: false, enforce: false }), IN_PUBLISH), /OPERATING_WINDOW_NOT_ENABLED/);

  // Malformed timestamps, non-UTC offsets, invalid budgets, or <24h retention drain fail closed
  assert.throws(() => tm.techmemeProductionGate(fullConfig({ ...validWin, start_at_utc: '2026-12-15T00:00:00+03:00' }), IN_PUBLISH), /INVALID_OPERATING_WINDOW/);
  assert.throws(() => tm.techmemeProductionGate(fullConfig({ ...validWin, maintenance_end_at_utc: '2026-12-21T12:00:00.000Z' }), IN_PUBLISH), /RETENTION_DRAIN_WINDOW_TOO_SHORT/);
  assert.throws(() => tm.techmemeProductionGate(fullConfig({ ...validWin, configured_budget_executions: 0 }), IN_PUBLISH), /INVALID_EXECUTION_BUDGET/);

  // Before start -> both blocked
  assert.throws(() => tm.techmemeProductionGate(fullConfig(validWin), BEFORE), /OPERATING_WINDOW_NOT_STARTED/);
  assert.throws(() => tm.techmemeMaintenanceGate(fullConfig(validWin), BEFORE), /OPERATING_WINDOW_NOT_STARTED/);

  // Inside publish window -> both allowed
  tm.techmemeProductionGate(fullConfig(validWin), IN_PUBLISH);
  tm.techmemeMaintenanceGate(fullConfig(validWin), IN_PUBLISH);

  // Inside 25h retention-drain window -> publish blocked, maintenance ALLOWED to clean up recent posts!
  assert.throws(() => tm.techmemeProductionGate(fullConfig(validWin), IN_DRAIN), /OPERATING_WINDOW_PUBLISH_EXPIRED/);
  tm.techmemeMaintenanceGate(fullConfig(validWin), IN_DRAIN);

  // At/after maintenance cutoff -> both blocked
  assert.throws(() => tm.techmemeProductionGate(fullConfig(validWin), AFTER_MAINT), /OPERATING_WINDOW_PUBLISH_EXPIRED/);
  assert.throws(() => tm.techmemeMaintenanceGate(fullConfig(validWin), AFTER_MAINT), /OPERATING_WINDOW_EXPIRED/);
});

test('Operating window: generated WF-01 Production Acceptance Gate and WF-03 Maintenance Configuration enforce operating_window in sandbox', () => {
  require('../scripts/build-workflows');
  const wf01 = JSON.parse(fs.readFileSync(path.join(__dirname, '../workflows/news-publisher.json'), 'utf8'));
  const wf03 = JSON.parse(fs.readFileSync(path.join(__dirname, '../workflows/retention-maintenance.json'), 'utf8'));

  const pubGateCode = wf01.nodes.find(n => n.name === 'Production Acceptance Gate').parameters.jsCode;
  const maintGateCode = wf03.nodes.find(n => n.name === 'Maintenance Configuration').parameters.jsCode;

  // WF-01 gate rejects even when all 6 boolean flags are true if operating_window is missing or disabled
  const runWf01Gate = cfg => vm.runInNewContext('(function(){' + pubGateCode + '})()', {
    Date: { now: () => IN_PUBLISH, parse: Date.parse },
    $input: { first: () => ({ json: cfg }) }
  });
  assert.throws(() => runWf01Gate(fullConfig(config.operating_window)), /OPERATING_WINDOW_NOT_ENABLED/);
  assert.throws(() => runWf01Gate(fullConfig(undefined)), /OPERATING_WINDOW_NOT_ENABLED/);

  const validWin = {
    enabled: true,
    start_at_utc: START,
    publish_end_at_utc: PUB_END,
    maintenance_end_at_utc: MAINT_END,
    configured_budget_executions: 745,
    safety_margin_percent: 10
  };
  assert.equal(runWf01Gate(fullConfig(validWin))[0].json.mode, 'production');

  // WF-01 gate rejects during retention-drain period
  assert.throws(() => vm.runInNewContext('(function(){' + pubGateCode + '})()', {
    Date: { now: () => IN_DRAIN, parse: Date.parse },
    $input: { first: () => ({ json: fullConfig(validWin) }) }
  }), /OPERATING_WINDOW_PUBLISH_EXPIRED/);

  // WF-03 default Maintenance Configuration fails closed
  assert.throws(() => vm.runInNewContext('(function(){' + maintGateCode + '})()', { Date }), /MAINTENANCE_ACCEPTANCE_REQUIRED/);
});
