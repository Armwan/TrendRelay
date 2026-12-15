'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { formatTechmemeMessage, formatTehranTimestamp, extractTechmemePublisher } = require('../scripts/format-message');

test('Formatting: Asia/Tehran timestamp formatting removes milliseconds and handles UTC+03:30 date rollover', () => {
  assert.equal(formatTehranTimestamp(Date.parse('2026-12-14T16:30:45.789Z')), '14 Dec 2026, 20:00 IRST (Asia/Tehran)');
  assert.equal(formatTehranTimestamp(Date.parse('2026-12-14T22:15:12.123Z')), '15 Dec 2026, 01:45 IRST (Asia/Tehran)');
});

test('Formatting: conservative publisher extraction identifies real outlets and falls back to Techmeme when uncertain', () => {
  assert.equal(extractTechmemePublisher('Headline Text (Jane Doe/The Verge)'), 'The Verge');
  assert.equal(extractTechmemePublisher('Headline Text (TechCrunch)'), 'TechCrunch');
  assert.equal(extractTechmemePublisher('Headline Without Parentheses'), null);
  assert.equal(extractTechmemePublisher('Synthetic Demo (Fictional Demo)'), null);
  assert.equal(extractTechmemePublisher('Synthetic Demo (Synthetic Desk)'), null);
  assert.equal(extractTechmemePublisher('Headline (https://evil.example)'), null);

  const realWithPub = formatTechmemeMessage({
    source: 'techmeme_rss',
    title: 'Chip Architecture Study <v2> & Benchmarks (Alex/Ars Technica)',
    article_url: 'https://example.com/story',
    discussion_url: 'https://www.techmeme.com/261215/p01',
    published_at: Date.parse('2026-12-15T06:00:59.999Z')
  }, false);
  assert(!realWithPub.text.includes('SYNTHETIC TEST'));
  assert.match(realWithPub.text, /^<b>Chip Architecture Study &lt;v2&gt; &amp; Benchmarks \(Alex\/Ars Technica\)<\/b>/);
  assert.match(realWithPub.text, /📰 Publisher: Ars Technica · via Techmeme/);
  assert.match(realWithPub.text, /🕒 Published: 15 Dec 2026, 09:30 IRST \(Asia\/Tehran\)/);
  assert.equal(realWithPub.disable_web_page_preview, true);

  const fallbackMsg = formatTechmemeMessage({
    source: 'techmeme_rss',
    title: 'Headline Without Outlet Suffix',
    article_url: null,
    discussion_url: 'https://www.techmeme.com/261215/p02',
    published_at: Date.parse('2026-12-15T06:00:00.000Z')
  }, true);
  assert.match(fallbackMsg.text, /^🧪 SYNTHETIC TEST — NOT REAL NEWS/);
  assert.match(fallbackMsg.text, /📰 Source: Techmeme/);
  assert.equal(fallbackMsg.reply_markup.inline_keyboard.length, 1);
});
