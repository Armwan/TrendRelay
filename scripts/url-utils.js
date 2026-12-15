'use strict';
// Strict HTTP(S) URL subset that runs safely in n8n sandboxes without URL globals.
// Unsupported URL forms are rejected rather than guessed or rewritten.
function parseHttp(value) {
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

function safeUrl(value) {
  return parseHttp(value)?.href || null;
}

function articleKey(value) {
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

module.exports = { parseHttp, safeUrl, articleKey };
