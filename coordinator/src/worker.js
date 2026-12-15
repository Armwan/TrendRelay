// Cloudflare Worker entry point routing authenticated requests to the single named SQLite Durable Object.
// Enforces distinct routine vs administrative authorization boundaries.
import { authenticateRequest, readBoundedJsonBody } from './authentication.js';
export { TrendRelayCoordinator } from './durable-object.js';

function jsonError(code, status) {
  return new Response(JSON.stringify({ error: code }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

const ROUTES = new Map([
  ['GET /v1/status', { internalPath: '/internal/status', mutating: false, scope: 'routine' }],
  ['POST /v1/publish', { internalPath: '/internal/publish', mutating: true, scope: 'routine' }],
  ['POST /v1/retention/run', { internalPath: '/internal/retention', mutating: true, scope: 'routine' }],
  ['POST /v1/reconcile', { internalPath: '/internal/reconcile', mutating: true, scope: 'admin' }],
  ['POST /v1/qa/cleanup', { internalPath: '/internal/qa-cleanup', mutating: true, scope: 'admin' }],
  ['POST /v1/admin/delete-synthetic-qa', { internalPath: '/internal/admin-delete-synthetic-qa', mutating: true, scope: 'admin' }],
  ['POST /v1/admin/takedown', { internalPath: '/internal/admin-takedown', mutating: true, scope: 'admin' }]
]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = ROUTES.get(`${request.method} ${url.pathname}`);
    if (!route) {
      return jsonError('NOT_FOUND', 404);
    }

    try {
      const auth = authenticateRequest(request, env, Date.now(), {
        mutating: route.mutating,
        scope: route.scope
      });
      let bodyText = null;
      let payloadHash = '';

      if (route.mutating) {
        const parsed = await readBoundedJsonBody(request);
        bodyText = JSON.stringify(parsed.body);
        payloadHash = parsed.payloadHash;
      }

      const transportMode = String(env?.TRANSPORT_MODE || '').trim();
      const coordinatorName = transportMode === 'production_telegram'
        ? (env?.LIVE_COORDINATOR_NAME || 'trendrelay-live-ledger')
        : (env?.COORDINATOR_NAME || 'trendrelay-qa-ledger');
      const id = env.COORDINATOR.idFromName(coordinatorName);
      const stub = env.COORDINATOR.get(id);

      const headers = new Headers({ 'content-type': 'application/json' });
      if (auth.requestId) headers.set('x-internal-request-id', auth.requestId);
      if (auth.ownerId) headers.set('x-internal-owner-id', auth.ownerId);
      if (payloadHash) headers.set('x-internal-payload-hash', payloadHash);

      return await stub.fetch(`https://coordinator.internal${route.internalPath}`, {
        method: request.method,
        headers,
        body: route.mutating ? bodyText : undefined
      });
    } catch (err) {
      const code = typeof err?.code === 'string' ? err.code : 'COORDINATOR_INTERNAL_ERROR';
      const status = Number.isInteger(err?.status) ? err.status : 500;
      return jsonError(code, status);
    }
  }
};
