'use strict';
// Rolling RSS windows do not signal upstream retractions; disappearance from feed.xml is NOT deletion.
// Apply 24-hour TTL retention only and fail closed on unresolved deliveries lacking a confirmed message ID.
function shouldDeleteTechmeme(record, now = Date.now()) {
  if (!record || typeof record !== 'object' || !Number.isFinite(Date.parse(record.reserved_at))) {
    throw Error('REVALIDATION_FAILED');
  }
  return now - Date.parse(record.reserved_at) >= 24 * 3600000;
}

function evaluateTechmemeRetention(record, now = Date.now()) {
  const remove = shouldDeleteTechmeme(record, now);
  if (remove && !record.telegram_message_id) {
    throw Error('RECONCILE_UNCERTAIN_DELIVERY_BEFORE_RETENTION');
  }
  return { ...record, remove };
}

module.exports = { shouldDeleteTechmeme, evaluateTechmemeRetention };
