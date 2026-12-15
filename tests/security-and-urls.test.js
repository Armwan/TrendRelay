'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { safeUrl, articleKey } = require('../scripts/url-utils');
const { confirmDelivery } = require('../scripts/deduplicate');
const { scan } = require('../scripts/security-scan');

test('URL normalization strips tracking params while preserving signed query values and repeated parameters', () => {
  assert.equal(
    articleKey('https://EXAMPLE.com:443/news/item?id=10&utm_source=rss&sig=a%2Bb%3Dc&tag=1&tag=2&fbclid=xyz#sec'),
    'https://example.com/news/item?id=10&sig=a%2Bb%3Dc&tag=1&tag=2'
  );
  assert.equal(safeUrl('javascript:alert(1)'), null);
  assert.equal(safeUrl('https://user:pass@example.com/a'), null);
  assert.equal(safeUrl('http://example.com:80/path'), 'http://example.com/path');
});

test('Delivery confirmation accepts only valid positive integer message_id and chat.id', () => {
  assert.equal(confirmDelivery({ ok: true, result: { message_id: 42, chat: { id: -1001234567890 } } }), '42');
  assert.throws(() => confirmDelivery({ ok: false, result: { message_id: 42, chat: { id: -1001234567890 } } }), /TELEGRAM_DELIVERY_UNCERTAIN/);
  assert.throws(() => confirmDelivery({ ok: true, result: {} }), /TELEGRAM_DELIVERY_UNCERTAIN/);
  assert.throws(() => confirmDelivery(null), /TELEGRAM_DELIVERY_UNCERTAIN/);
});

test('Security scan passes cleanly on public repository and flags synthetic token signatures', () => {
  assert.deepEqual(scan(), []);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trendrelay-sec-'));
  try {
    fs.writeFileSync(path.join(dir, 'leak.txt'), '12345678' + ':' + 'A'.repeat(35));
    assert.equal(scan(dir).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
