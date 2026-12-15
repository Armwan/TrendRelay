'use strict';
const { safeUrl } = require('./url-utils');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const UNCERTAIN_PUBLISHER_RE = /^(?:fictional demo|synthetic desk|desk|demo|thread|video|podcast|audio|opinion|analysis|editorial|report|news)$/i;

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function formatTehranTimestamp(ms) {
  const d = new Date(ms + 210 * 60000);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mon = MONTHS[d.getUTCMonth()];
  const yyyy = d.getUTCFullYear();
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${dd} ${mon} ${yyyy}, ${hh}:${mm} IRST (Asia/Tehran)`;
}

function extractTechmemePublisher(title) {
  if (typeof title !== 'string') return null;
  const m = /\(([^()]{2,80})\)\s*$/.exec(title.trim());
  if (!m) return null;
  const inner = m[1].trim();
  if (/[<>[\]{}]|https?:\/\//i.test(inner)) return null;
  const pub = inner.includes('/') ? inner.split('/').pop().trim() : inner;
  if (!pub || pub.length < 2 || pub.length > 60) return null;
  if (UNCERTAIN_PUBLISHER_RE.test(pub)) return null;
  return pub;
}

function formatTechmemeMessage(p, synthetic = false) {
  if (!safeUrl(p?.discussion_url) || (p.article_url && !safeUrl(p.article_url))) {
    throw Error('INVALID_PUBLISH_URL');
  }
  if (typeof p.title !== 'string' || !p.title.trim() || !Number.isFinite(p.published_at)) {
    throw Error('INVALID_PUBLISH_ITEM');
  }
  const publisher = extractTechmemePublisher(p.title);
  const sourceLine = publisher ? `📰 Publisher: ${escapeHtml(publisher)} · via Techmeme` : '📰 Source: Techmeme';
  const lines = [];
  if (synthetic) lines.push('🧪 SYNTHETIC TEST — NOT REAL NEWS', '');
  lines.push(`<b>${escapeHtml(p.title)}</b>`, '', sourceLine, '🕒 Published: ' + formatTehranTimestamp(p.published_at));
  const buttons = [];
  if (p.article_url) buttons.push({ text: 'Read Original Article', url: p.article_url });
  buttons.push({ text: 'View on Techmeme', url: p.discussion_url });
  return {
    text: lines.join('\n'),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: buttons.map(b => [b]) }
  };
}

function formatMessage(p, synthetic = false) {
  return formatTechmemeMessage(p, synthetic);
}

module.exports = {
  escapeHtml,
  formatMessage,
  formatTechmemeMessage,
  formatTehranTimestamp,
  extractTechmemePublisher
};
