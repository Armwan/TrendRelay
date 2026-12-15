// Constant-time authentication with distinct routine vs administrative authorization boundaries,
// bounded streaming body parsing, timestamp skew validation, and SHA-256 payload hashing.

export const MAX_BODY_BYTES = 32 * 1024;
export const MAX_TIMESTAMP_SKEW_SECONDS = 300;
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const OWNER_ID_RE = /^[A-Za-z0-9_.:-]{3,128}$/;

export class AuthError extends Error {
  constructor(code, status = 401) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ba[i] || 0) ^ (bb[i] || 0);
  }
  return diff === 0;
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function isValidConfiguredSecret(val) {
  return typeof val === 'string' && val.length >= 32 && !/REPLACE_WITH|PLACEHOLDER/i.test(val);
}

// Supports both legacy boolean 4th arg (requireMutatingHeaders) and options object { mutating, scope }.
export function authenticateRequest(request, env, nowMs, opts = true) {
  const mutating = typeof opts === 'boolean' ? opts : opts?.mutating !== false;
  const scope = typeof opts === 'object' && opts?.scope === 'admin' ? 'admin' : 'routine';

  const routineKey = typeof env?.COORDINATOR_API_KEY === 'string' ? env.COORDINATOR_API_KEY : '';
  const adminKey = typeof env?.COORDINATOR_ADMIN_API_KEY === 'string' ? env.COORDINATOR_ADMIN_API_KEY : '';

  if (scope === 'admin') {
    // Administrative reconciliation MUST use a distinct configured secret; routine credentials are never accepted.
    if (!isValidConfiguredSecret(adminKey) || (isValidConfiguredSecret(routineKey) && constantTimeEqual(adminKey, routineKey))) {
      throw new AuthError('COORDINATOR_ADMIN_AUTH_NOT_CONFIGURED', 503);
    }
  } else {
    if (!isValidConfiguredSecret(routineKey)) {
      throw new AuthError('COORDINATOR_AUTH_NOT_CONFIGURED', 503);
    }
  }

  const authHeader = request.headers.get('authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    throw new AuthError('AUTHENTICATION_REQUIRED', 401);
  }
  const token = authHeader.slice(7);
  const expectedKey = scope === 'admin' ? adminKey : routineKey;
  if (!constantTimeEqual(token, expectedKey)) {
    throw new AuthError(scope === 'admin' ? 'ADMIN_AUTHENTICATION_FAILED' : 'AUTHENTICATION_FAILED', 401);
  }

  const tsRaw = request.headers.get('x-trendrelay-timestamp') || '';
  if (!/^[0-9]{9,12}$/.test(tsRaw)) {
    throw new AuthError('INVALID_REQUEST_TIMESTAMP', 401);
  }
  const tsSec = Number(tsRaw);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(tsSec) || Math.abs(nowSec - tsSec) > MAX_TIMESTAMP_SKEW_SECONDS) {
    throw new AuthError('EXPIRED_REQUEST_TIMESTAMP', 401);
  }

  const requestId = request.headers.get('x-trendrelay-request-id') || '';
  const ownerId = request.headers.get('x-trendrelay-owner-id') || '';

  if (mutating) {
    if (!REQUEST_ID_RE.test(requestId)) throw new AuthError('INVALID_REQUEST_ID', 400);
    if (!OWNER_ID_RE.test(ownerId)) throw new AuthError('INVALID_OWNER_ID', 400);
  }

  return { scope, requestId, ownerId, timestampSec: tsSec };
}

export async function readBoundedJsonBody(request, maxBytes = MAX_BODY_BYTES) {
  const contentLen = request.headers.get('content-length');
  if (contentLen && Number(contentLen) > maxBytes) {
    throw new AuthError('PAYLOAD_TOO_LARGE', 413);
  }

  let total = 0;
  const chunks = [];
  if (request.body && typeof request.body.getReader === 'function') {
    const reader = request.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new AuthError('PAYLOAD_TOO_LARGE', 413);
        }
        chunks.push(value);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  } else {
    const buf = await request.arrayBuffer();
    total = buf.byteLength;
    if (total > maxBytes) throw new AuthError('PAYLOAD_TOO_LARGE', 413);
    chunks.push(new Uint8Array(buf));
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { combined.set(c, offset); offset += c.byteLength; }

  const rawText = new TextDecoder('utf-8', { fatal: false }).decode(combined);
  let parsed = {};
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new AuthError('INVALID_JSON_BODY', 400);
    }
  }
  const canonical = JSON.stringify(parsed);
  const payloadHash = await sha256Hex(canonical);
  return { body: parsed, payloadHash, byteLength: total };
}
