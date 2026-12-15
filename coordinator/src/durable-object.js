// Cloudflare SQLite-backed Durable Object implementing the authoritative TrendRelay mutation boundary.
import { DurableObject } from 'cloudflare:workers';
import { wrapDurableObjectStorage, migrateSchema } from './storage.js';
import { CoordinatorEngine, CoordinatorError } from './state-machine.js';
import { createTelegramTransport } from './telegram-transport.js';
import { createCloudMockTransport } from './cloud-mock-transport.js';
import { validatePublishRequest } from './validation.js';

function parseUtcIsoMs(val) {
  if (typeof val !== 'string' || !/Z$/.test(val.trim())) return NaN;
  return Date.parse(val.trim());
}

function parseConfig(env) {
  const transportMode = typeof env?.TRANSPORT_MODE === 'string' ? env.TRANSPORT_MODE.trim() : '';
  const allowRealContent = env?.ALLOW_REAL_CONTENT === 'true';
  const operatingMode = typeof env?.OPERATING_MODE === 'string' ? env.OPERATING_MODE.trim() : '';
  let operatingWindow = null;
  if (allowRealContent || operatingMode) {
    const startUtc = typeof env?.OPERATING_START_AT_UTC === 'string' ? env.OPERATING_START_AT_UTC.trim() : '';
    const pubEndUtc = typeof env?.OPERATING_PUBLISH_END_AT_UTC === 'string' ? env.OPERATING_PUBLISH_END_AT_UTC.trim() : '';
    const maintEndUtc = typeof env?.OPERATING_MAINTENANCE_END_AT_UTC === 'string' ? env.OPERATING_MAINTENANCE_END_AT_UTC.trim() : '';
    operatingWindow = {
      mode: operatingMode,
      startUtc,
      publishEndUtc: pubEndUtc,
      maintenanceEndUtc: maintEndUtc,
      startMs: parseUtcIsoMs(startUtc),
      publishEndMs: parseUtcIsoMs(pubEndUtc),
      maintenanceEndMs: parseUtcIsoMs(maintEndUtc)
    };
  }
  const maxPostsPerCycle = Math.max(1, Math.min(3, Number(env?.MAX_POSTS_PER_CYCLE) || 3));
  const maxCandidatesPerRequest = Math.max(
    maxPostsPerCycle,
    Math.min(25, Number(env?.MAX_CANDIDATES_PER_REQUEST) || 25)
  );
  return {
    transportMode,
    maxPostsPerCycle,
    maxCandidatesPerRequest,
    maxPostsPerDay: Math.max(1, Math.min(30, Number(env?.MAX_POSTS_PER_DAY) || 30)),
    maxNewsAgeHours: Math.max(1, Number(env?.MAX_NEWS_AGE_HOURS) || 24),
    retentionTtlHours: Math.max(0, Number(env?.RETENTION_TTL_HOURS ?? 24)),
    rateLimitPerMinute: Math.max(1, Number(env?.RATE_LIMIT_PER_MINUTE) || 60),
    allowRealContent,
    operatingWindow,
    strictSyntheticManifest: env?.STRICT_SYNTHETIC_MANIFEST === 'true',
    protectedMessageIds: String(env?.PROTECTED_MESSAGE_IDS || '').split(',').map(s => s.trim()).filter(Boolean)
  };
}

function buildTransport(store, env, config) {
  if (config.allowRealContent) {
    const pw = config.operatingWindow;
    const validMode = pw && (pw.mode === 'personal_private_non_commercial' || pw.mode === 'approved_redistribution');
    if (!validMode || !Number.isFinite(pw.startMs) || !Number.isFinite(pw.publishEndMs) || !Number.isFinite(pw.maintenanceEndMs) ||
        pw.publishEndMs <= pw.startMs || (pw.maintenanceEndMs - pw.publishEndMs) < 24 * 3600000) {
      throw new CoordinatorError('INVALID_OPERATING_CONFIG', 503);
    }
  }
  if (config.transportMode === 'cloud_qa_mock') {
    if (config.allowRealContent || !config.strictSyntheticManifest) {
      throw new CoordinatorError('INVALID_TRANSPORT_CONFIG', 503);
    }
    return createCloudMockTransport(store, env);
  }
  if (config.transportMode === 'local_loopback_mock') {
    if (env?.ALLOW_MOCK_TELEGRAM_TRANSPORT !== 'true') {
      throw new CoordinatorError('INVALID_TRANSPORT_CONFIG', 503);
    }
    return createTelegramTransport(env);
  }
  if (config.transportMode === 'production_telegram') {
    if (env?.ALLOW_MOCK_TELEGRAM_TRANSPORT === 'true') {
      throw new CoordinatorError('INVALID_TRANSPORT_CONFIG', 503);
    }
    return createTelegramTransport(env);
  }
  throw new CoordinatorError('INVALID_TRANSPORT_CONFIG', 503);
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

export class TrendRelayCoordinator extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.store = wrapDurableObjectStorage(ctx.storage);
    this.config = parseConfig(env);
    this.configError = null;
    try {
      this.telegram = buildTransport(this.store, env, this.config);
      this.engine = new CoordinatorEngine(this.store, this.telegram, this.config);
    } catch (err) {
      this.configError = err;
    }
    ctx.blockConcurrencyWhile(async () => {
      migrateSchema(this.store, Date.now());
    });
  }

  async fetch(request) {
    if (this.configError) {
      return jsonResponse({ error: this.configError.code || 'INVALID_TRANSPORT_CONFIG' }, 503);
    }
    const url = new URL(request.url);
    const requestId = request.headers.get('x-internal-request-id') || '';
    const ownerId = request.headers.get('x-internal-owner-id') || '';
    const payloadHash = request.headers.get('x-internal-payload-hash') || '';

    try {
      if (request.method === 'GET' && url.pathname === '/internal/status') {
        return jsonResponse(this.engine.getStatus(), 200);
      }

      if (request.method === 'POST' && url.pathname === '/internal/publish') {
        const body = await request.json();
        const validated = validatePublishRequest(body, this.config, Date.now());
        const out = await this.engine.publishBatch({
          requestId,
          ownerId,
          payloadHash,
          validatedItems: validated.items,
          synthetic: validated.synthetic
        });
        console.log(JSON.stringify({
          event: 'publish_cycle',
          ok: out.body?.ok === true,
          replayed: out.replayed === true,
          operation_id: out.body?.operation_id || null,
          execution_timestamp: out.body?.execution_timestamp || new Date().toISOString(),
          rss_items_fetched: validated.rssItemsFetched,
          eligible_candidates: out.body?.eligible_candidates ?? validated.items.length,
          duplicate_candidates: out.body?.duplicate_candidates ?? 0,
          new_publications: out.body?.new_publications ?? 0,
          telegram_message_ids: out.body?.telegram_message_ids || [],
          remaining_daily_budget: out.body?.remaining_daily_budget ?? null,
          stop_reason: out.body?.stop_reason || null,
          failure_reason: out.body?.ok === true ? null : (out.body?.error || 'COORDINATOR_ERROR')
        }));
        return jsonResponse(out.body, out.httpStatus);
      }

      if (request.method === 'POST' && url.pathname === '/internal/retention') {
        const body = await request.json();
        const out = await this.engine.runRetention({
          requestId,
          ownerId,
          payloadHash,
          maxBatch: body?.max_batch
        });
        return jsonResponse(out.body, out.httpStatus);
      }

      if (request.method === 'POST' && url.pathname === '/internal/reconcile') {
        const body = await request.json();
        const out = this.engine.reconcile({
          requestId,
          ownerId,
          payloadHash,
          rowId: body?.row_id,
          expectedOperationId: body?.expected_operation_id,
          expectedGeneration: body?.expected_generation,
          expectedState: body?.expected_state,
          targetState: body?.target_state,
          telegramMessageId: body?.telegram_message_id,
          verificationNote: body?.verification_note,
          operatorConfirmedProcessHalted: body?.operator_confirmed_process_halted === true
        });
        return jsonResponse(out.body, out.httpStatus);
      }

      if (request.method === 'POST' && url.pathname === '/internal/qa-cleanup') {
        const out = this.engine.cleanupCloudQa({ requestId, ownerId, payloadHash });
        return jsonResponse(out.body, out.httpStatus);
      }

      if (request.method === 'POST' && url.pathname === '/internal/admin-delete-synthetic-qa') {
        const body = await request.json();
        const out = await this.engine.deleteSyntheticQaMessage({
          requestId,
          ownerId,
          payloadHash,
          postId: body?.post_id,
          telegramMessageId: body?.telegram_message_id,
          verificationNote: body?.verification_note
        });
        return jsonResponse(out.body, out.httpStatus);
      }

      if (request.method === 'POST' && url.pathname === '/internal/admin-takedown') {
        const body = await request.json();
        const out = await this.engine.takedownPublication({
          requestId,
          ownerId,
          payloadHash,
          rowId: body?.row_id,
          telegramMessageId: body?.telegram_message_id,
          reason: body?.reason,
          verificationNote: body?.verification_note
        });
        return jsonResponse(out.body, out.httpStatus);
      }

      return jsonResponse({ error: 'NOT_FOUND' }, 404);
    } catch (err) {
      const code = typeof err?.code === 'string' ? err.code : 'COORDINATOR_INTERNAL_ERROR';
      const status = Number.isInteger(err?.status) ? err.status : 500;
      if (request.method === 'POST' && url.pathname === '/internal/publish') {
        console.log(JSON.stringify({
          event: 'publish_cycle',
          ok: false,
          execution_timestamp: new Date().toISOString(),
          failure_reason: code,
          http_status: status
        }));
      }
      return jsonResponse({ error: code }, status);
    }
  }
}
