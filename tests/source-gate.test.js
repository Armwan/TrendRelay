'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const tm = require('../scripts/techmeme-adapter');
const config = require('../config/techmeme.example.json');

test('Source gate: scoped limited-use gate permits bounded operation while keeping techmeme_redistribution_approved false', () => {
  assert.equal(config.techmeme_redistribution_approved, false);
  assert.equal(config.techmeme_limited_use_approved, false);

  const now = Date.parse('2026-12-16T12:00:00.000Z');
  const windowCfg = {
    ...config,
    techmeme_access_approved: true,
    techmeme_redistribution_approved: false, // Explicitly FALSE — Techmeme has not granted redistribution permission
    techmeme_limited_use_approved: true,
    deletion_process_verified: true,
    single_writer_verified: true,
    quota_verified: true,
    telegram_verified: true,
    operating_window: {
      enabled: true,
      start_at_utc: '2026-01-01T00:00:00.000Z',
      publish_end_at_utc: '2026-12-31T00:00:00.000Z',
      maintenance_end_at_utc: '2027-01-02T00:00:00.000Z',
      configured_budget_executions: 746,
      safety_margin_percent: 10
    }
  };

  tm.techmemeProductionGate(windowCfg, now);
  tm.techmemeMaintenanceGate(windowCfg, now);

  // Removing both source-use flags fails closed
  assert.throws(() => tm.techmemeProductionGate({ ...windowCfg, techmeme_limited_use_approved: false }, now), /PRODUCTION_ACCEPTANCE_REQUIRED/);
  // Past publish deadline fails closed for publish, still allows retention drain
  const inDrain = Date.parse('2027-01-01T12:00:00.000Z');
  assert.throws(() => tm.techmemeProductionGate(windowCfg, inDrain), /OPERATING_WINDOW_PUBLISH_EXPIRED/);
  tm.techmemeMaintenanceGate(windowCfg, inDrain);
});
