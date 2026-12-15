// Independent server-side Techmeme validation, strict synthetic fixture enforcement,
// URL normalization, and Telegram formatting.
import { isAuthorizedCloudQaFixture } from './synthetic-manifest.js';

export const MAX_TITLE_LENGTH = 1000;
export const MAX_DESCRIPTION_LENGTH = 20000;
export const MAX_URL_LENGTH = 2048;

const SYNTHETIC_TITLE_RE = /^(?:\[SYNTHETIC\]|\[QA\]|Synthetic |Workerd Synthetic )/i;
const SYNTHETIC_HOST_RE = /^(?:example\.(?:com|org|net)|[a-z0-9-]+\.example)$/i;

export function parseHttp(value) {
  if (typeof value !== 'string' || /[^\x21-\x7e]|[\\<>"`{}|^]/.test(value) || /%(?![0-9a-f]{2})/i.test(value)) return null;
  const m = /^(https?):\/\/([^/?#]+)([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(value);
  if (!m) return null;
  const authority = /^([a-z0-9.-]+)(?::([0-9]{1,5}))?$/i.exec(m[2]);
  if (!authority) return null;
  const hostname = authority[1].toLowerCase();
  const labels = hostname.split('.');
  if (hostname.length > 253 || labels.length < 2 || labels.some(s => !s || s.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(s))) return null;
  const port = authority[2] ? Number(authority[2]) : null;
  if (port !== null && (port < 1 || port > 65535)) return null;
  const scheme = m[1].toLowerCase();
  const portText = port === null || (scheme === 'https' && port === 443) || (scheme === 'http' && port === 80) ? '' : ':' + port;
  const base = scheme + '://' + hostname + portText + (m[3] || '/');
  return { hostname, port, portText, base, query: m[4] || '', fragment: m[5] || '', href: base + (m[4] || '') + (m[5] || '') };
}

export function safeUrl(value) {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return null;
  return parseHttp(value)?.href || null;
}

export function articleKey(value) {
  const u = parseHttp(value);
  if (!u) return null;
  const parts = u.query
    ? u.query.slice(1).split('&').filter(pair => {
        let key;
        try { key = decodeURIComponent(pair.split('=')[0].replace(/\+/g, ' ')).toLowerCase(); } catch { return true; }
        return !/^utm_/.test(key) && !['fbclid', 'gclid', 'mc_cid', 'mc_eid'].includes(key);
      })
    : [];
  return u.base + (parts.length ? '?' + parts.join('&') : '');
}

export function isTechmemeUrl(value) {
  const parsed = parseHttp(value);
  if (!parsed) return false;
  // Reject nonstandard ports and non-HTTPS schemes on Techmeme permalinks
  if (!parsed.href.startsWith('https://') || parsed.portText !== '') return false;
  return parsed.hostname === 'techmeme.com' || parsed.hostname === 'www.techmeme.com';
}

function decodeEntities(text) {
  return String(text)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => { const cp = parseInt(hex, 16); return Number.isFinite(cp) && cp >= 0x20 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''; })
    .replace(/&#([0-9]+);/g, (_, dec) => { const cp = parseInt(dec, 10); return Number.isFinite(cp) && cp >= 0x20 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''; })
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function canonicalToken(url) {
  const m = /^https:\/\/(?:www\.)?techmeme\.com\/(\d{6}\/p\d+)(?:[/?#]|$)/i.exec(url);
  return m ? m[1].toLowerCase() : null;
}

export function extractTechmemeIdentity(guidValue, linkValue) {
  const rawGuid = typeof guidValue === 'string' ? guidValue.trim() : '';
  const rawLink = typeof linkValue === 'string' ? linkValue.trim() : '';
  if (rawGuid.length > MAX_URL_LENGTH || rawLink.length > MAX_URL_LENGTH) return null;
  const guidUrl = rawGuid && isTechmemeUrl(rawGuid) ? safeUrl(rawGuid) : null;
  const linkUrl = rawLink && isTechmemeUrl(rawLink) ? safeUrl(rawLink) : null;
  if (rawGuid && !guidUrl) return null;
  if (rawLink && !linkUrl) return null;
  if (!guidUrl && !linkUrl) return null;
  const guidTok = guidUrl ? canonicalToken(guidUrl) : null;
  const linkTok = linkUrl ? canonicalToken(linkUrl) : null;
  if (guidTok && linkTok && guidTok !== linkTok) return null;
  if (guidUrl && linkUrl && !guidTok && !linkTok && articleKey(guidUrl) !== articleKey(linkUrl)) return null;
  const token = guidTok || linkTok;
  const discussionUrl = linkUrl || guidUrl;
  if (token) return { post_id: 'techmeme:' + token, discussion_url: discussionUrl };
  const fallbackKey = articleKey(guidUrl || linkUrl);
  if (!fallbackKey) return null;
  return { post_id: 'techmeme:url:' + fallbackKey, discussion_url: discussionUrl };
}

export function extractArticleUrlFromHtml(html) {
  if (typeof html !== 'string' || !html.trim() || html.length > MAX_DESCRIPTION_LENGTH) return null;
  const unescaped = decodeEntities(html);
  const boldAnchorRe = /<b(?:\s[^>]*)?>\s*<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>[\s\S]*?<\/a>\s*<\/b>/gi;
  const candidates = new Set();
  for (const m of unescaped.matchAll(boldAnchorRe)) {
    const raw = (m[1] || m[2] || '').trim();
    if (!raw || raw.length > MAX_URL_LENGTH) continue;
    const cleaned = safeUrl(raw);
    if (!cleaned || isTechmemeUrl(cleaned)) continue;
    candidates.add(cleaned);
  }
  if (candidates.size !== 1) return null;
  return [...candidates][0];
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const UNCERTAIN_PUBLISHER_RE = /^(?:fictional demo|synthetic desk|desk|demo|thread|video|podcast|audio|opinion|analysis|editorial|report|news)$/i;

export function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function formatTehranTimestamp(ms) {
  const d = new Date(ms + 210 * 60000);
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mon = MONTHS[d.getUTCMonth()];
  const yyyy = d.getUTCFullYear();
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${dd} ${mon} ${yyyy}, ${hh}:${mm} IRST (Asia/Tehran)`;
}

export function extractTechmemePublisher(title) {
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

export function formatTechmemeMessage(item, synthetic = false) {
  if (!safeUrl(item?.discussion_url) || (item.article_url && !safeUrl(item.article_url))) {
    throw new ValidationError('INVALID_PUBLISH_URL', 400);
  }
  const publisher = extractTechmemePublisher(item.title);
  const sourceLine = publisher ? `📰 Publisher: ${escapeHtml(publisher)} · via Techmeme` : '📰 Source: Techmeme';
  const lines = [];
  if (synthetic) lines.push('🧪 SYNTHETIC TEST — NOT REAL NEWS', '');
  lines.push(`<b>${escapeHtml(item.title)}</b>`, '', sourceLine, '🕒 Published: ' + formatTehranTimestamp(item.published_at));
  const buttons = [];
  if (item.article_url) buttons.push({ text: 'Read Original Article', url: item.article_url });
  buttons.push({ text: 'View on Techmeme', url: item.discussion_url });
  return { text: lines.join('\n'), parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: buttons.map(b => [b]) } };
}

export class ValidationError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const FORBIDDEN_TOP_FIELDS = [
  'chat_id', 'chatId', 'text', 'reply_markup', 'parse_mode',
  'techmeme_access_approved', 'techmeme_redistribution_approved', 'allow_real_content',
  'single_writer_verified', 'quota_verified', 'deletion_process_verified', 'telegram_verified',
  'fencing_token', 'generation', 'now', 'server_time', 'owner_override'
];

function assertAuthorizedSyntheticFixture(title, articleUrl) {
  if (!SYNTHETIC_TITLE_RE.test(title)) {
    throw new ValidationError('UNAUTHORIZED_SYNTHETIC_FIXTURE', 403);
  }
  if (articleUrl) {
    const parsed = parseHttp(articleUrl);
    if (!parsed || !SYNTHETIC_HOST_RE.test(parsed.hostname)) {
      throw new ValidationError('UNAUTHORIZED_SYNTHETIC_FIXTURE', 403);
    }
  }
}

function parseValidatedTimestamp(raw) {
  const hasIso = typeof raw.isoDate === 'string' && raw.isoDate.trim().length > 0;
  const hasPub = typeof raw.pubDate === 'string' && raw.pubDate.trim().length > 0;
  const hasNum = typeof raw.published_at === 'number';
  if (!hasIso && !hasPub && !hasNum) throw new ValidationError('INVALID_TIMESTAMP', 400);

  const isoTs = hasIso ? Date.parse(raw.isoDate.trim()) : null;
  const pubTs = hasPub ? Date.parse(raw.pubDate.trim()) : null;
  if (hasIso && !Number.isFinite(isoTs)) throw new ValidationError('INVALID_TIMESTAMP', 400);
  if (hasPub && !Number.isFinite(pubTs)) throw new ValidationError('INVALID_TIMESTAMP', 400);
  if (hasIso && hasPub && Math.abs(isoTs - pubTs) > 60000) {
    throw new ValidationError('INCONSISTENT_TIMESTAMPS', 400);
  }
  if (hasNum && !Number.isFinite(raw.published_at)) throw new ValidationError('INVALID_TIMESTAMP', 400);
  return hasIso ? isoTs : (hasPub ? pubTs : raw.published_at);
}

export function validatePublishRequest(body, config, nowMs) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('INVALID_REQUEST_BODY', 400);
  }
  for (const f of FORBIDDEN_TOP_FIELDS) {
    if (Object.hasOwn(body, f)) throw new ValidationError('FORBIDDEN_CALLER_FIELD', 400);
  }

  const isSynthetic = body.synthetic === true;
  if (!isSynthetic) {
    if (!config.allowRealContent) {
      throw new ValidationError('REAL_CONTENT_DISABLED', 403);
    }
    if (config.operatingWindow) {
      const { startMs, publishEndMs } = config.operatingWindow;
      if (!Number.isFinite(startMs) || !Number.isFinite(publishEndMs) || publishEndMs <= startMs) {
        throw new ValidationError('INVALID_OPERATING_WINDOW', 503);
      }
      if (nowMs < startMs) throw new ValidationError('OPERATING_WINDOW_NOT_STARTED', 403);
      if (nowMs >= publishEndMs) throw new ValidationError('OPERATING_PUBLISH_WINDOW_EXPIRED', 403);
    }
  }

  if (!Array.isArray(body.items) || body.items.length === 0) {
    throw new ValidationError('ITEMS_REQUIRED', 400);
  }
  const hasExplicitCandidateLimit = config.maxCandidatesPerRequest !== undefined && config.maxCandidatesPerRequest !== null;
  const maxCandidates = hasExplicitCandidateLimit
    ? Math.max(1, Math.min(25, Number(config.maxCandidatesPerRequest)))
    : Math.max(1, Math.min(25, Number(config.maxPostsPerCycle) || 3));
  if (body.items.length > maxCandidates) {
    throw new ValidationError(hasExplicitCandidateLimit ? 'CANDIDATE_BATCH_LIMIT_EXCEEDED' : 'CYCLE_LIMIT_EXCEEDED', 400);
  }

  const maxAgeMs = config.maxNewsAgeHours * 3600000;
  const validated = [];

  for (const raw of body.items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ValidationError('INVALID_ITEM', 400);
    }
    for (const f of ['chat_id', 'text', 'reply_markup', 'score', 'comments']) {
      if (Object.hasOwn(raw, f) && raw[f] !== null && raw[f] !== undefined) {
        throw new ValidationError('FORBIDDEN_ITEM_FIELD', 400);
      }
    }

    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    if (!title || title.length > MAX_TITLE_LENGTH) {
      throw new ValidationError('INVALID_TITLE', 400);
    }

    const identity = extractTechmemeIdentity(raw.guid, raw.link || raw.discussion_url);
    if (!identity) {
      throw new ValidationError('INVALID_TECHMEME_URL', 400);
    }
    if (raw.post_id !== undefined && raw.post_id !== identity.post_id) {
      throw new ValidationError('FORGED_POST_ID', 400);
    }

    const publishedAt = parseValidatedTimestamp(raw);
    if (publishedAt > nowMs || nowMs - publishedAt > maxAgeMs) {
      throw new ValidationError('ITEM_OUT_OF_AGE_WINDOW', 400);
    }

    let articleUrl = null;
    if (typeof raw.content === 'string' || typeof raw.description === 'string') {
      const html = typeof raw.content === 'string' ? raw.content : raw.description;
      if (html.length > MAX_DESCRIPTION_LENGTH) throw new ValidationError('DESCRIPTION_TOO_LARGE', 400);
      articleUrl = extractArticleUrlFromHtml(html);
    } else if (raw.article_url !== undefined && raw.article_url !== null) {
      const cleaned = safeUrl(raw.article_url);
      if (!cleaned || isTechmemeUrl(cleaned)) throw new ValidationError('INVALID_ARTICLE_URL', 400);
      articleUrl = cleaned;
    }

    // Strict synthetic fixture validation is enforced whenever synthetic === true,
    // even when real-content publication is enabled. A caller-supplied flag never bypasses it.
    const recomputedKey = articleUrl ? articleKey(articleUrl) : null;
    if (isSynthetic) {
      if (config.strictSyntheticManifest) {
        if (!isAuthorizedCloudQaFixture(identity.post_id, title, recomputedKey)) {
          throw new ValidationError('UNAUTHORIZED_SYNTHETIC_FIXTURE', 403);
        }
      } else {
        assertAuthorizedSyntheticFixture(title, articleUrl);
      }
    }

    if (raw.article_key !== undefined && raw.article_key !== null && raw.article_key !== recomputedKey) {
      throw new ValidationError('FORGED_ARTICLE_KEY', 400);
    }

    const item = {
      source: 'techmeme_rss',
      post_id: identity.post_id,
      title,
      article_url: articleUrl,
      article_key: recomputedKey,
      discussion_url: identity.discussion_url,
      published_at: publishedAt
    };
    const telegramPayload = formatTechmemeMessage(item, isSynthetic);
    validated.push({ item, telegramPayload });
  }

  const rssItemsFetched = Number.isInteger(body.rss_items_fetched) && body.rss_items_fetched >= 0 && body.rss_items_fetched <= 100
    ? body.rss_items_fetched
    : null;

  return { synthetic: isSynthetic, rssItemsFetched, items: validated };
}
