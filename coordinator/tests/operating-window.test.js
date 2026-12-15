import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePublishRequest } from '../src/validation.js';

const START = Date.parse('2026-01-01T00:00:00.000Z');
const PUB_END = Date.parse('2026-12-31T00:00:00.000Z');
const MAINT_END = Date.parse('2027-01-02T00:00:00.000Z');

const windowCfg = {
  maxPostsPerCycle: 3,
  maxNewsAgeHours: 24,
  allowRealContent: true,
  strictSyntheticManifest: true,
  operatingWindow: {
    mode: 'personal_private_non_commercial',
    startUtc: '2026-01-01T00:00:00.000Z',
    publishEndUtc: '2026-12-31T00:00:00.000Z',
    maintenanceEndUtc: '2027-01-02T00:00:00.000Z',
    startMs: START,
    publishEndMs: PUB_END,
    maintenanceEndMs: MAINT_END
  }
};

function realItem(nowMs) {
  return {
    title: 'Real Tech Story Headline (Reporter/TechOutlet)',
    link: 'https://www.techmeme.com/261215/p42#a261215p42',
    guid: 'https://www.techmeme.com/261215/p42#a261215p42',
    isoDate: new Date(nowMs - 600000).toISOString(),
    content: '<P><B><A href="https://techoutlet.example/story-42">Story</A></B></P>'
  };
}

test('Operating window: Coordinator enforces pilot publish deadline on real content AND keeps strict synthetic manifest enforced', () => {
  const before = START - 1000;
  const inside = START + 3600000;
  const after = PUB_END;

  // Before pilot start -> rejected fail-closed
  assert.throws(() => validatePublishRequest({ synthetic: false, items: [realItem(before)] }, windowCfg, before), /OPERATING_WINDOW_NOT_STARTED/);

  // Inside pilot publish window -> real content accepted
  const ok = validatePublishRequest({ synthetic: false, items: [realItem(inside)] }, windowCfg, inside);
  assert.equal(ok.synthetic, false);
  assert.equal(ok.items.length, 1);
  assert(!ok.items[0].telegramPayload.text.includes('SYNTHETIC TEST'));
  assert.match(ok.items[0].telegramPayload.text, /<b>Real Tech Story Headline \(Reporter\/TechOutlet\)<\/b>/);

  // At/after pilot publish deadline -> rejected fail-closed at Coordinator mutation boundary!
  assert.throws(() => validatePublishRequest({ synthetic: false, items: [realItem(after)] }, windowCfg, after), /OPERATING_PUBLISH_WINDOW_EXPIRED/);

  // Synthetic fixture validation is NOT weakened even while allowRealContent === true!
  assert.throws(() => validatePublishRequest({
    synthetic: true,
    items: [realItem(inside)]
  }, windowCfg, inside), /UNAUTHORIZED_SYNTHETIC_FIXTURE/);
});
