// Explicit server-side synthetic fixture manifest used for QA and smoke tests.
// When STRICT_SYNTHETIC_MANIFEST === 'true', only fixtures listed here are accepted as synthetic.
// All fixtures are fictional: reserved example.com URLs and the 000000/pNNN QA namespace.

export const CLOUD_QA_TITLE_PREFIX = '[QA] Synthetic ';
export const ALLOWED_QA_TITLE_PREFIXES = Object.freeze([
  '[QA] Synthetic ',
  '[DEMO] Synthetic Demo — '
]);

export const CLOUD_QA_FIXTURE_MANIFEST = Object.freeze({
  'techmeme:000000/p901': {
    expectedArticleKey: 'https://example.com/qa/story-901?id=901',
    mockDelayMs: 1500,
    simulateUncertain: false
  },
  'techmeme:000000/p902': {
    expectedArticleKey: 'https://example.com/qa/story-901?id=901',
    mockDelayMs: 0,
    simulateUncertain: false
  },
  'techmeme:000000/p903': {
    expectedArticleKey: null,
    mockDelayMs: 0,
    simulateUncertain: false
  },
  'techmeme:000000/p904': {
    expectedArticleKey: 'https://example.com/qa/story-904?id=904',
    mockDelayMs: 0,
    simulateUncertain: false
  },
  'techmeme:000000/p905': {
    expectedArticleKey: 'https://example.com/qa/story-905?id=905',
    mockDelayMs: 0,
    simulateUncertain: false
  },
  'techmeme:000000/p906': {
    expectedArticleKey: 'https://example.com/qa/story-906?id=906',
    mockDelayMs: 0,
    simulateUncertain: false
  },
  'techmeme:000000/p911': {
    expectedArticleKey: 'https://example.com/qa/story-911?id=911',
    mockDelayMs: 0,
    simulateUncertain: false
  },
  'techmeme:000000/p912': {
    expectedArticleKey: null,
    mockDelayMs: 0,
    simulateUncertain: false
  },
  'techmeme:000000/p921': {
    expectedTitle: '[DEMO] Synthetic Demo — Next-Generation AI Accelerator Introduces Improved Energy Efficiency (Fictional Demo)',
    expectedArticleKey: 'https://example.com/demo/ai-accelerator-efficiency?id=921',
    mockDelayMs: 0,
    simulateUncertain: false
  },
  'techmeme:000000/p922': {
    expectedTitle: '[DEMO] Synthetic Demo — New Open-Source Framework Simplifies Embedded Systems Development (Fictional Demo)',
    expectedArticleKey: 'https://example.com/demo/embedded-open-source-framework?id=922',
    mockDelayMs: 0,
    simulateUncertain: false
  },
  'techmeme:000000/p923': {
    expectedTitle: '[DEMO] Synthetic Demo — Researchers Explore Advanced Battery Technologies for Portable Devices (Fictional Demo)',
    expectedArticleKey: null,
    mockDelayMs: 0,
    simulateUncertain: false
  },
  'techmeme:000000/p999': {
    expectedArticleKey: 'https://example.com/qa/story-999?id=999',
    mockDelayMs: 100,
    simulateUncertain: true
  }
});

export function lookupManifestFixture(postId) {
  return Object.hasOwn(CLOUD_QA_FIXTURE_MANIFEST, postId) ? CLOUD_QA_FIXTURE_MANIFEST[postId] : null;
}

export function isAuthorizedCloudQaFixture(postId, title, articleKeyValue) {
  const entry = lookupManifestFixture(postId);
  if (!entry) return false;
  if (typeof title !== 'string' || !ALLOWED_QA_TITLE_PREFIXES.some(p => title.startsWith(p))) return false;
  if (entry.expectedTitle && title !== entry.expectedTitle) return false;
  if ((entry.expectedArticleKey || null) !== (articleKeyValue || null)) return false;
  return true;
}
