'use strict';
function selectPosts(posts, history, config, now = Date.now()) {
  const ids = new Set(history.map(r => r.post_id));
  const urls = new Set(history.map(r => r.article_key).filter(Boolean));
  const day = new Date(now).toISOString().slice(0, 10);
  // Every reserved, confirmed, retired, or uncertain row consumes a UTC daily slot conservatively.
  const used = history.filter(r => r.reserved_at?.slice(0, 10) === day).length;
  const limit = Math.max(0, Math.min(config.publishing.max_posts_per_cycle, config.publishing.max_posts_per_day - used));
  const out = [];
  for (const p of posts) {
    if (out.length >= limit) break;
    if (ids.has(p.post_id) || (p.article_key && urls.has(p.article_key))) continue;
    ids.add(p.post_id);
    if (p.article_key) urls.add(p.article_key);
    out.push(p);
  }
  return out;
}

function confirmDelivery(response) {
  const r = response?.result || response;
  if (response?.ok === false || !Number.isSafeInteger(r?.message_id) || !r?.chat?.id) {
    throw Error('TELEGRAM_DELIVERY_UNCERTAIN');
  }
  return String(r.message_id);
}

module.exports = { selectPosts, confirmDelivery };
