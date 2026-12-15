// Zero-network QA mock Telegram transport (TRANSPORT_MODE=cloud_qa_mock).
// - Makes ZERO external network calls and requires NO real Telegram Bot Token.
// - Persists durable send_count, delete_count, and deterministic synthetic message IDs in DO SQLite.
// - Controlled server-side behavior driven strictly by CLOUD_QA_FIXTURE_MANIFEST (no caller fault injection).

import { TelegramTransportError } from './telegram-transport.js';
import { lookupManifestFixture } from './synthetic-manifest.js';

export function createCloudMockTransport(store, env) {
  const allowedChatId = typeof env?.ALLOWED_CHAT_ID === 'string' ? env.ALLOWED_CHAT_ID.trim() : '';
  const allowRealContent = env?.ALLOW_REAL_CONTENT === 'true';
  const protectedIds = new Set(
    String(env?.PROTECTED_MESSAGE_IDS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
  );

  if (allowRealContent) {
    throw new TelegramTransportError('INVALID_TRANSPORT_CONFIG', false);
  }
  if (!/^-100[0-9]+$/.test(allowedChatId)) {
    throw new TelegramTransportError('INVALID_ALLOWED_CHAT_ID', false);
  }

  return {
    mode: 'cloud_qa_mock',
    allowedChatId,
    protectedIds,
    async sendMessage(_formatted, itemMeta = {}) {
      const fixture = lookupManifestFixture(itemMeta?.post_id || '');
      if (!fixture) {
        throw new TelegramTransportError('UNAUTHORIZED_SYNTHETIC_FIXTURE', false);
      }

      if (fixture.mockDelayMs > 0) {
        await new Promise(r => setTimeout(r, fixture.mockDelayMs));
      }

      const nowIso = new Date().toISOString();
      const allocated = store.transactionSync(() => {
        const row = store.get('SELECT send_count, next_message_id FROM cloud_mock_metrics WHERE singleton_id = 1');
        const msgId = row.next_message_id;
        store.run(
          'UPDATE cloud_mock_metrics SET send_count = send_count + 1, next_message_id = next_message_id + 1, last_operation_at = ? WHERE singleton_id = 1',
          [nowIso]
        );
        return String(msgId);
      });

      if (fixture.simulateUncertain) {
        throw new TelegramTransportError('TELEGRAM_DELIVERY_UNCERTAIN', true);
      }
      return { message_id: allocated, chat_id: allowedChatId };
    },
    async deleteMessage(messageId) {
      const mid = String(messageId ?? '').trim();
      if (!/^[1-9][0-9]*$/.test(mid)) {
        throw new TelegramTransportError('INVALID_MESSAGE_ID', false);
      }
      if (protectedIds.has(mid)) {
        throw new TelegramTransportError('PROTECTED_MESSAGE_ID', false);
      }
      const nowIso = new Date().toISOString();
      store.transactionSync(() => {
        store.run(
          'UPDATE cloud_mock_metrics SET delete_count = delete_count + 1, last_operation_at = ? WHERE singleton_id = 1',
          [nowIso]
        );
      });
      return { deleted: true, message_id: mid };
    }
  };
}
