import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePublishRequest } from '../src/validation.js';

const cfg = {
  maxPostsPerCycle: 3,
  maxNewsAgeHours: 24,
  allowRealContent: false,
  strictSyntheticManifest: true
};

test('Smoke fixtures: strict manifest accepts the exact 3 authorized smoke-test fixtures with proper button layouts and rejects modified titles/URLs', () => {
  const nowMs = Date.now();
  const iso = new Date(nowMs - 600000).toISOString();

  const items = [
    {
      title: '[DEMO] Synthetic Demo — Next-Generation AI Accelerator Introduces Improved Energy Efficiency (Fictional Demo)',
      link: 'https://www.techmeme.com/000000/p921#a000000p921',
      guid: 'https://www.techmeme.com/000000/p921#a000000p921',
      isoDate: iso,
      content: '<P><B><A href="https://example.com/demo/ai-accelerator-efficiency?id=921&utm_source=demo">AI Accelerator Demo</A></B></P>'
    },
    {
      title: '[DEMO] Synthetic Demo — New Open-Source Framework Simplifies Embedded Systems Development (Fictional Demo)',
      link: 'https://www.techmeme.com/000000/p922#a000000p922',
      guid: 'https://www.techmeme.com/000000/p922#a000000p922',
      isoDate: iso,
      content: '<P><B><A href="https://example.com/demo/embedded-open-source-framework?id=922&utm_source=demo">Embedded Framework Demo</A></B></P>'
    },
    {
      title: '[DEMO] Synthetic Demo — Researchers Explore Advanced Battery Technologies for Portable Devices (Fictional Demo)',
      link: 'https://www.techmeme.com/000000/p923#a000000p923',
      guid: 'https://www.techmeme.com/000000/p923#a000000p923',
      isoDate: iso,
      content: '<P><A href="https://www.techmeme.com/000000/p923#a000000p923">Permalink</A> Fictional Techmeme-only demo item</P>'
    }
  ];

  const validated = validatePublishRequest({ synthetic: true, items }, cfg, nowMs);
  assert.equal(validated.items.length, 3);
  assert.equal(validated.items[0].telegramPayload.reply_markup.inline_keyboard.length, 2);
  assert.equal(validated.items[1].telegramPayload.reply_markup.inline_keyboard.length, 2);
  assert.equal(validated.items[2].telegramPayload.reply_markup.inline_keyboard.length, 1);
  assert.match(validated.items[0].telegramPayload.text, /SYNTHETIC TEST — NOT REAL NEWS/);

  // Tampered title for p921 rejected even with valid prefix + article_key
  assert.throws(() => validatePublishRequest({
    synthetic: true,
    items: [{ ...items[0], title: '[DEMO] Synthetic Demo — Tampered Real Headline' }]
  }, cfg, nowMs), /UNAUTHORIZED_SYNTHETIC_FIXTURE/);

  // Tampered URL for p921 rejected
  assert.throws(() => validatePublishRequest({
    synthetic: true,
    items: [{ ...items[0], content: '<P><B><A href="https://example.com/demo/other?id=999">Other</A></B></P>' }]
  }, cfg, nowMs), /UNAUTHORIZED_SYNTHETIC_FIXTURE/);
});
