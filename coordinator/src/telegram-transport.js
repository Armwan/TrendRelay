// Isolated Telegram Bot API transport with:
// - Fixed non-overridable destination (ALLOWED_CHAT_ID)
// - End-to-end bounded timeout covering connection, headers, body consumption, and JSON parsing
// - Bounded upstream response size (64 KB)
// - Redirect rejection (redirect: 'manual', never leaks bot token to another host)
// - Official endpoint restriction (mock transport allowed ONLY via explicit test flag + loopback/mock URL)
// - Operator-designated protected message IDs (PROTECTED_MESSAGE_IDS) and zero automatic retries

export const OFFICIAL_TELEGRAM_API_BASE = 'https://api.telegram.org';
export const MAX_TELEGRAM_RESPONSE_BYTES = 64 * 1024;
const LOOPBACK_MOCK_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]{2,5}$/i;

export class TelegramTransportError extends Error {
  constructor(code, uncertain = true) {
    super(code);
    this.code = code;
    this.uncertain = uncertain;
  }
}

async function readBoundedResponseText(res, maxBytes, signal) {
  const contentLen = res.headers?.get?.('content-length');
  if (contentLen && Number(contentLen) > maxBytes) {
    throw new TelegramTransportError('TELEGRAM_RESPONSE_TOO_LARGE', true);
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    const onAbort = () => { try { reader.cancel(); } catch {} };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      while (true) {
        if (signal?.aborted) throw new TelegramTransportError('TELEGRAM_TIMEOUT', true);
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new TelegramTransportError('TELEGRAM_RESPONSE_TOO_LARGE', true);
        }
        chunks.push(value);
      }
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
      try { reader.releaseLock(); } catch {}
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) { merged.set(c, offset); offset += c.byteLength; }
    return new TextDecoder('utf-8').decode(merged);
  }

  if (typeof res.text === 'function') {
    const text = await res.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new TelegramTransportError('TELEGRAM_RESPONSE_TOO_LARGE', true);
    }
    return text;
  }

  if (typeof res.json === 'function') {
    const obj = await res.json();
    const serialized = JSON.stringify(obj);
    if (new TextEncoder().encode(serialized).byteLength > maxBytes) {
      throw new TelegramTransportError('TELEGRAM_RESPONSE_TOO_LARGE', true);
    }
    return serialized;
  }

  throw new TelegramTransportError('TELEGRAM_INVALID_RESPONSE', true);
}

export function createTelegramTransport(env, fetchImpl = globalThis.fetch) {
  const token = typeof env?.TELEGRAM_BOT_TOKEN === 'string' ? env.TELEGRAM_BOT_TOKEN.trim() : '';
  const allowedChatId = typeof env?.ALLOWED_CHAT_ID === 'string' ? env.ALLOWED_CHAT_ID.trim() : '';
  const allowMock = env?.ALLOW_MOCK_TELEGRAM_TRANSPORT === 'true';
  const configuredBase = (typeof env?.TELEGRAM_API_BASE === 'string' && env.TELEGRAM_API_BASE.trim()
    ? env.TELEGRAM_API_BASE.trim()
    : OFFICIAL_TELEGRAM_API_BASE).replace(/\/+$/, '');
  const timeoutMs = Math.max(50, Math.min(30000, Number(env?.TELEGRAM_TIMEOUT_MS) || 10000));
  const maxRespBytes = Math.max(256, Math.min(MAX_TELEGRAM_RESPONSE_BYTES, Number(env?.MAX_TELEGRAM_RESPONSE_BYTES) || MAX_TELEGRAM_RESPONSE_BYTES));
  const protectedIds = new Set(
    String(env?.PROTECTED_MESSAGE_IDS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
  );

  function assertConfigured() {
    if (!token || /REPLACE_WITH|PLACEHOLDER/i.test(token)) {
      throw new TelegramTransportError('TELEGRAM_NOT_CONFIGURED', false);
    }
    if (!/^-100[0-9]+$/.test(allowedChatId)) {
      throw new TelegramTransportError('INVALID_ALLOWED_CHAT_ID', false);
    }
    const isOfficial = configuredBase === OFFICIAL_TELEGRAM_API_BASE;
    const isAllowedLoopbackMock = allowMock && LOOPBACK_MOCK_RE.test(configuredBase);
    if (!isOfficial && !isAllowedLoopbackMock) {
      throw new TelegramTransportError('INVALID_TELEGRAM_ENDPOINT', false);
    }
  }

  async function callApi(method, payload) {
    assertConfigured();
    const uncertainCode = method === 'deleteMessage' ? 'TELEGRAM_DELETE_UNCERTAIN' : 'TELEGRAM_DELIVERY_UNCERTAIN';
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);

    try {
      const res = await fetchImpl(`${configuredBase}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: controller.signal
      });

      // Reject unexpected redirects immediately so bot token is never leaked to another host
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        throw new TelegramTransportError('TELEGRAM_REDIRECT_REJECTED', true);
      }

      if (!res || !res.ok) {
        throw new TelegramTransportError(uncertainCode, true);
      }

      const rawText = await readBoundedResponseText(res, maxRespBytes, controller.signal);
      if (timedOut || controller.signal.aborted) {
        throw new TelegramTransportError(uncertainCode, true);
      }

      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        throw new TelegramTransportError(uncertainCode, true);
      }
      return data;
    } catch (err) {
      if (err instanceof TelegramTransportError) throw err;
      throw new TelegramTransportError(uncertainCode, true);
    } finally {
      // Timeout covers full connection + headers + body consumption + JSON parsing
      clearTimeout(timer);
    }
  }

  return {
    allowedChatId,
    protectedIds,
    async sendMessage(formatted) {
      const data = await callApi('sendMessage', {
        chat_id: allowedChatId,
        text: formatted.text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: formatted.reply_markup
      });
      const r = data?.result;
      if (
        data?.ok !== true ||
        !Number.isSafeInteger(r?.message_id) ||
        r.message_id <= 0 ||
        String(r?.chat?.id) !== allowedChatId
      ) {
        throw new TelegramTransportError('TELEGRAM_DELIVERY_UNCERTAIN', true);
      }
      return { message_id: String(r.message_id), chat_id: String(r.chat.id) };
    },
    async deleteMessage(messageId) {
      const mid = String(messageId ?? '').trim();
      if (!/^[1-9][0-9]*$/.test(mid)) {
        throw new TelegramTransportError('INVALID_MESSAGE_ID', false);
      }
      if (protectedIds.has(mid)) {
        throw new TelegramTransportError('PROTECTED_MESSAGE_ID', false);
      }
      const data = await callApi('deleteMessage', {
        chat_id: allowedChatId,
        message_id: Number(mid)
      });
      if (data?.ok !== true || data?.result !== true) {
        throw new TelegramTransportError('TELEGRAM_DELETE_UNCERTAIN', true);
      }
      return { deleted: true, message_id: mid };
    }
  };
}
