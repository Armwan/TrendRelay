// Authoritative single-writer state machine:
// - Distinct scoped idempotency (request_id + route_scope + payload_hash)
// - In-process active execution guard blocking reconciliation during active external I/O
// - Strict reconciliation preconditions (operation_id, generation, expected_state, verification_note, audit log, generation bump)
// - Targeted per-operation unresolved idempotency cleanup (never clears unrelated unresolved requests)

import { lookupManifestFixture } from './synthetic-manifest.js';

export const STATES = Object.freeze({
  RESERVED: 'reserved',
  SEND_IN_PROGRESS: 'send_in_progress',
  PUBLISHED: 'published',
  UNCERTAIN_DELIVERY: 'uncertain_delivery',
  DELETION_IN_PROGRESS: 'deletion_in_progress',
  RETIRED: 'retired',
  RECONCILIATION_REQUIRED: 'reconciliation_required'
});

const UNRESOLVED_STATES = [
  STATES.SEND_IN_PROGRESS,
  STATES.UNCERTAIN_DELIVERY,
  STATES.DELETION_IN_PROGRESS,
  STATES.RECONCILIATION_REQUIRED
];

export const ALLOWED_TRANSITIONS = Object.freeze({
  [STATES.RESERVED]: [STATES.SEND_IN_PROGRESS, STATES.RECONCILIATION_REQUIRED],
  [STATES.SEND_IN_PROGRESS]: [STATES.PUBLISHED, STATES.UNCERTAIN_DELIVERY, STATES.RECONCILIATION_REQUIRED],
  [STATES.PUBLISHED]: [STATES.DELETION_IN_PROGRESS],
  [STATES.DELETION_IN_PROGRESS]: [STATES.RETIRED, STATES.RECONCILIATION_REQUIRED],
  [STATES.UNCERTAIN_DELIVERY]: [STATES.RECONCILIATION_REQUIRED, STATES.PUBLISHED, STATES.RETIRED],
  [STATES.RECONCILIATION_REQUIRED]: [STATES.PUBLISHED, STATES.RETIRED],
  [STATES.RETIRED]: []
});

export class CoordinatorError extends Error {
  constructor(code, status = 409) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export class CoordinatorEngine {
  constructor(store, telegram, config = {}, clock = { now: () => Date.now() }) {
    this.store = store;
    this.telegram = telegram;
    this.clock = clock;
    // Tracks actively executing external I/O inside this DO isolate so reconcile() never races an in-flight call.
    this._activeExternalOpId = null;
    const maxPostsPerCycle = Math.max(1, Math.min(3, config.maxPostsPerCycle ?? 3));
    this.config = {
      maxPostsPerCycle,
      maxCandidatesPerRequest: Math.max(maxPostsPerCycle, Math.min(25, config.maxCandidatesPerRequest ?? 25)),
      maxPostsPerDay: config.maxPostsPerDay ?? 30,
      maxNewsAgeHours: config.maxNewsAgeHours ?? 24,
      retentionTtlHours: config.retentionTtlHours ?? 24,
      leaseMs: config.leaseMs ?? 30000,
      rateLimitPerMinute: config.rateLimitPerMinute ?? 60,
      idempotencyTtlMs: config.idempotencyTtlMs ?? 24 * 3600000,
      allowRealContent: config.allowRealContent === true,
      operatingWindow: config.operatingWindow || null,
      strictSyntheticManifest: config.strictSyntheticManifest === true,
      transportMode: config.transportMode || 'unknown',
      protectedMessageIds: new Set([...(config.protectedMessageIds || [])])
    };
  }

  _utcDay(ms) {
    return new Date(ms).toISOString().slice(0, 10);
  }

  _checkRateLimit(nowMs) {
    const windowMin = Math.floor(nowMs / 60000);
    this.store.run('DELETE FROM rate_limits WHERE window_minute < ?', [windowMin - 5]);
    const row = this.store.get('SELECT request_count FROM rate_limits WHERE window_minute = ?', [windowMin]);
    if (row && row.request_count >= this.config.rateLimitPerMinute) {
      throw new CoordinatorError('RATE_LIMIT_EXCEEDED', 429);
    }
    if (row) {
      this.store.run('UPDATE rate_limits SET request_count = request_count + 1 WHERE window_minute = ?', [windowMin]);
    } else {
      this.store.run('INSERT INTO rate_limits (window_minute, request_count) VALUES (?, 1)', [windowMin]);
    }
  }

  _beginIdempotentRequest(requestId, routeScope, payloadHash, nowMs) {
    // Only evict COMPLETED requests past TTL; NEVER evict unresolved or in_progress requests.
    this.store.run("DELETE FROM idempotency_requests WHERE status = 'completed' AND expires_at <= ?", [nowMs]);

    const existing = this.store.get(
      'SELECT request_id, route_scope, payload_hash, status, http_status, response_json FROM idempotency_requests WHERE request_id = ?',
      [requestId]
    );
    if (existing) {
      if (existing.route_scope !== routeScope) {
        throw new CoordinatorError('REQUEST_ID_ROUTE_MISMATCH', 409);
      }
      if (existing.payload_hash !== payloadHash) {
        throw new CoordinatorError('REQUEST_ID_PAYLOAD_MISMATCH', 409);
      }
      if (existing.status === 'completed') {
        return {
          replayed: true,
          httpStatus: existing.http_status || 200,
          body: JSON.parse(existing.response_json || '{}')
        };
      }
      throw new CoordinatorError('UNRESOLVED_OPERATION_BLOCKS_MUTATION', 409);
    }

    this.store.run(
      'INSERT INTO idempotency_requests (request_id, route_scope, payload_hash, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      [requestId, routeScope, payloadHash, 'in_progress', nowMs, nowMs + this.config.idempotencyTtlMs]
    );
    return { replayed: false };
  }

  _completeIdempotentRequest(requestId, status, httpStatus, bodyObj) {
    this.store.run(
      'UPDATE idempotency_requests SET status = ?, http_status = ?, response_json = ? WHERE request_id = ?',
      [status, httpStatus, JSON.stringify(bodyObj), requestId]
    );
  }

  _acquireGuardTx(ownerId, operationType, operationId, nowMs) {
    const guard = this.store.get('SELECT * FROM mutation_guard WHERE singleton_id = 1');

    if (guard.active_operation_id) {
      if (guard.owner_id === ownerId) {
        throw new CoordinatorError('SAME_OWNER_REACQUISITION_REJECTED', 409);
      }
      if (guard.external_io_dispatched === 1 || guard.unresolved_reason) {
        throw new CoordinatorError('UNRESOLVED_OPERATION_BLOCKS_MUTATION', 409);
      }
      if (guard.expires_at > nowMs) {
        throw new CoordinatorError('MUTATION_IN_PROGRESS', 409);
      }
      throw new CoordinatorError('UNRESOLVED_OPERATION_BLOCKS_MUTATION', 409);
    }

    const unresolved = this.store.get(
      `SELECT id, state FROM publications WHERE state IN ('reserved','send_in_progress','uncertain_delivery','deletion_in_progress','reconciliation_required') LIMIT 1`
    );
    if (unresolved) {
      throw new CoordinatorError('UNRESOLVED_OPERATION_BLOCKS_MUTATION', 409);
    }

    const nextGen = guard.generation + 1;
    const res = this.store.run(
      `UPDATE mutation_guard
       SET active_operation_id = ?, owner_id = ?, operation_type = ?, generation = ?,
           started_at = ?, expires_at = ?, external_io_dispatched = 0, unresolved_reason = NULL
       WHERE singleton_id = 1 AND active_operation_id IS NULL AND generation = ?`,
      [operationId, ownerId, operationType, nextGen, nowMs, nowMs + this.config.leaseMs, guard.generation]
    );
    if (res.changes !== 1) throw new CoordinatorError('MUTATION_IN_PROGRESS', 409);

    return { operationId, ownerId, operationType, generation: nextGen };
  }

  _assertGuardOwnershipTx(op, requireUnexpired = true) {
    const nowMs = this.clock.now();
    const guard = this.store.get('SELECT * FROM mutation_guard WHERE singleton_id = 1');
    if (
      !guard ||
      guard.active_operation_id !== op.operationId ||
      guard.owner_id !== op.ownerId ||
      guard.generation !== op.generation
    ) {
      throw new CoordinatorError('STALE_OPERATION_REJECTED', 409);
    }
    if (requireUnexpired && guard.expires_at <= nowMs) {
      throw new CoordinatorError('OPERATION_LEASE_EXPIRED', 409);
    }
    return nowMs;
  }

  _releaseGuardTx(op) {
    const res = this.store.run(
      `UPDATE mutation_guard
       SET active_operation_id = NULL, owner_id = NULL, operation_type = NULL,
           started_at = 0, expires_at = 0, external_io_dispatched = 0, unresolved_reason = NULL
       WHERE singleton_id = 1 AND active_operation_id = ? AND owner_id = ? AND generation = ? AND unresolved_reason IS NULL`,
      [op.operationId, op.ownerId, op.generation]
    );
    if (res.changes !== 1) throw new CoordinatorError('STALE_OPERATION_REJECTED', 409);
  }

  _markGuardUnresolvedTx(op, reason) {
    const res = this.store.run(
      `UPDATE mutation_guard
       SET unresolved_reason = ?, external_io_dispatched = 1
       WHERE singleton_id = 1 AND active_operation_id = ? AND owner_id = ? AND generation = ?`,
      [reason, op.operationId, op.ownerId, op.generation]
    );
    if (res.changes !== 1) throw new CoordinatorError('STALE_OPERATION_REJECTED', 409);
  }

  transitionPublicationTx(rowId, fromState, toState, op, extra = {}) {
    if (!ALLOWED_TRANSITIONS[fromState]?.includes(toState)) {
      throw new CoordinatorError('INVALID_STATE_TRANSITION', 409);
    }
    const isUnresolvedTarget = toState === STATES.UNCERTAIN_DELIVERY || toState === STATES.RECONCILIATION_REQUIRED;
    const nowMs = this._assertGuardOwnershipTx(op, !isUnresolvedTarget);
    const nowIso = new Date(nowMs).toISOString();

    let sql = 'UPDATE publications SET state = ?, updated_at = ?';
    const params = [toState, nowIso];

    if (Object.hasOwn(extra, 'telegram_message_id')) {
      sql += ', telegram_message_id = ?';
      params.push(extra.telegram_message_id);
    }
    if (Object.hasOwn(extra, 'publication_timestamp')) {
      sql += ', publication_timestamp = ?';
      params.push(extra.publication_timestamp);
    }
    if (extra.eraseSourceFields) {
      sql += ', post_id = NULL, article_key = NULL, telegram_message_id = NULL, publication_timestamp = NULL';
    }

    sql += ' WHERE id = ? AND state = ? AND operation_id = ? AND generation = ?';
    params.push(rowId, fromState, op.operationId, op.generation);

    const res = this.store.run(sql, params);
    if (res.changes !== 1) {
      throw new CoordinatorError('STALE_OPERATION_REJECTED', 409);
    }
    return nowIso;
  }

  async publishBatch({ requestId, ownerId, payloadHash, validatedItems, synthetic, hooks = {} }) {
    const startNow = this.clock.now();

    const init = this.store.transactionSync(() => {
      this._checkRateLimit(startNow);
      const idem = this._beginIdempotentRequest(requestId, 'routine:publish', payloadHash, startNow);
      if (idem.replayed) return { replayed: true, response: idem };
      const op = this._acquireGuardTx(ownerId, 'publish', requestId, startNow);
      return { replayed: false, op };
    });

    if (init.replayed) return init.response;
    const op = init.op;
    const results = [];
    const publishedMessageIds = [];
    const maxPublications = Math.max(1, Math.min(3, this.config.maxPostsPerCycle ?? 3));
    const sortedCandidates = [...validatedItems].sort(
      (a, b) => b.item.published_at - a.item.published_at || a.item.post_id.localeCompare(b.item.post_id)
    );
    let publishedCount = 0;
    let duplicateCount = 0;
    let stopReason = 'CANDIDATES_EXHAUSTED';
    let haltedUnresolved = false;

    try {
      for (const { item, telegramPayload } of sortedCandidates) {
        if (publishedCount >= maxPublications) {
          stopReason = 'CYCLE_CAP_REACHED';
          break;
        }

        const reserveResult = this.store.transactionSync(() => {
          const nowMs = this._assertGuardOwnershipTx(op, true);
          const day = this._utcDay(nowMs);
          const used = this.store.get('SELECT COUNT(*) AS c FROM publications WHERE utc_day = ?', [day]).c;
          if (used >= this.config.maxPostsPerDay) {
            return { skipped: true, reason: 'DAILY_BUDGET_EXCEEDED' };
          }
          const dupPost = this.store.get('SELECT id FROM publications WHERE post_id = ?', [item.post_id]);
          if (dupPost) return { skipped: true, reason: 'DUPLICATE_POST_ID' };
          if (item.article_key) {
            const dupArt = this.store.get('SELECT id FROM publications WHERE article_key = ?', [item.article_key]);
            if (dupArt) return { skipped: true, reason: 'DUPLICATE_ARTICLE_KEY' };
          }
          const nowIso = new Date(nowMs).toISOString();
          const info = this.store.run(
            `INSERT INTO publications
              (post_id, article_key, reserved_at, utc_day, state, operation_id, generation, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [item.post_id, item.article_key || null, nowIso, day, STATES.RESERVED, op.operationId, op.generation, nowIso]
          );
          return { skipped: false, rowId: info.lastInsertRowid, reserved_at: nowIso };
        });

        if (reserveResult.skipped) {
          results.push({ post_id: item.post_id, status: 'skipped', reason: reserveResult.reason });
          if (reserveResult.reason === 'DAILY_BUDGET_EXCEEDED') {
            stopReason = 'DAILY_BUDGET_EXCEEDED';
            break;
          }
          duplicateCount += 1;
          continue;
        }

        if (hooks.interruptBeforeSend) {
          this.store.transactionSync(() => {
            this._markGuardUnresolvedTx(op, 'INTERRUPTED_BEFORE_SEND');
            this._completeIdempotentRequest(requestId, 'unresolved', 500, { error: 'INTERRUPTED_BEFORE_SEND' });
          });
          haltedUnresolved = true;
          throw new CoordinatorError('INTERRUPTED_BEFORE_SEND', 500);
        }

        this.store.transactionSync(() => {
          this.transitionPublicationTx(reserveResult.rowId, STATES.RESERVED, STATES.SEND_IN_PROGRESS, op);
          this.store.run(
            'UPDATE mutation_guard SET external_io_dispatched = 1 WHERE singleton_id = 1 AND active_operation_id = ? AND generation = ?',
            [op.operationId, op.generation]
          );
        });

        let ack;
        this._activeExternalOpId = op.operationId;
        try {
          ack = await this.telegram.sendMessage(telegramPayload, item);
        } catch {
          this.store.transactionSync(() => {
            this.transitionPublicationTx(reserveResult.rowId, STATES.SEND_IN_PROGRESS, STATES.UNCERTAIN_DELIVERY, op);
            this._markGuardUnresolvedTx(op, 'TELEGRAM_DELIVERY_UNCERTAIN');
            this._completeIdempotentRequest(requestId, 'unresolved', 502, { error: 'TELEGRAM_DELIVERY_UNCERTAIN', row_id: reserveResult.rowId });
          });
          haltedUnresolved = true;
          throw new CoordinatorError('TELEGRAM_DELIVERY_UNCERTAIN', 502);
        } finally {
          if (this._activeExternalOpId === op.operationId) this._activeExternalOpId = null;
        }

        if (hooks.interruptAfterSend) {
          this.store.transactionSync(() => {
            this.transitionPublicationTx(reserveResult.rowId, STATES.SEND_IN_PROGRESS, STATES.UNCERTAIN_DELIVERY, op);
            this._markGuardUnresolvedTx(op, 'INTERRUPTED_AFTER_SEND');
            this._completeIdempotentRequest(requestId, 'unresolved', 500, { error: 'INTERRUPTED_AFTER_SEND', row_id: reserveResult.rowId });
          });
          haltedUnresolved = true;
          throw new CoordinatorError('INTERRUPTED_AFTER_SEND', 500);
        }

        try {
          if (hooks.failConfirmPersist) throw new CoordinatorError('CONFIRM_PERSIST_FAILED', 500);
          const confirmedAt = this.store.transactionSync(() => {
            const nowMs = this._assertGuardOwnershipTx(op, true);
            const ts = new Date(nowMs).toISOString();
            this.transitionPublicationTx(reserveResult.rowId, STATES.SEND_IN_PROGRESS, STATES.PUBLISHED, op, {
              telegram_message_id: ack.message_id,
              publication_timestamp: ts
            });
            return ts;
          });
          publishedCount += 1;
          publishedMessageIds.push(ack.message_id);
          results.push({
            post_id: item.post_id,
            row_id: reserveResult.rowId,
            status: 'published',
            telegram_message_id: ack.message_id,
            publication_timestamp: confirmedAt
          });
        } catch (err) {
          try {
            this.store.transactionSync(() => {
              this.transitionPublicationTx(reserveResult.rowId, STATES.SEND_IN_PROGRESS, STATES.RECONCILIATION_REQUIRED, op);
              this._markGuardUnresolvedTx(op, err.code || 'CONFIRM_PERSIST_FAILED');
              this._completeIdempotentRequest(requestId, 'unresolved', err.status || 500, { error: err.code || 'CONFIRM_PERSIST_FAILED', row_id: reserveResult.rowId });
            });
          } catch {}
          haltedUnresolved = true;
          throw err;
        }
      }

      const body = this.store.transactionSync(() => {
        const nowMs = this._assertGuardOwnershipTx(op, true);
        const day = this._utcDay(nowMs);
        const used = this.store.get('SELECT COUNT(*) AS c FROM publications WHERE utc_day = ?', [day]).c;
        const payload = {
          ok: true,
          synthetic,
          operation_id: op.operationId,
          execution_timestamp: new Date(nowMs).toISOString(),
          eligible_candidates: sortedCandidates.length,
          duplicate_candidates: duplicateCount,
          new_publications: publishedCount,
          telegram_message_ids: publishedMessageIds,
          remaining_daily_budget: Math.max(0, this.config.maxPostsPerDay - used),
          daily_budget_used: used,
          max_posts_per_cycle: maxPublications,
          stop_reason: stopReason,
          results
        };
        this._completeIdempotentRequest(requestId, 'completed', 200, payload);
        this._releaseGuardTx(op);
        return payload;
      });
      return { replayed: false, httpStatus: 200, body };
    } catch (err) {
      if (!haltedUnresolved) {
        try {
          this.store.transactionSync(() => {
            const g = this.store.get('SELECT external_io_dispatched, unresolved_reason FROM mutation_guard WHERE singleton_id = 1');
            if (g && g.external_io_dispatched === 0 && !g.unresolved_reason) {
              this._completeIdempotentRequest(requestId, 'completed', err.status || 500, { error: err.code || 'COORDINATOR_ERROR' });
              this._releaseGuardTx(op);
            }
          });
        } catch {}
      }
      throw err;
    }
  }

  async runRetention({ requestId, ownerId, payloadHash, maxBatch = 10, hooks = {} }) {
    const startNow = this.clock.now();
    const boundedBatch = Math.max(1, Math.min(30, Number(maxBatch) || 10));

    const init = this.store.transactionSync(() => {
      this._checkRateLimit(startNow);
      const idem = this._beginIdempotentRequest(requestId, 'routine:retention', payloadHash, startNow);
      if (idem.replayed) return { replayed: true, response: idem };
      const op = this._acquireGuardTx(ownerId, 'retention', requestId, startNow);
      return { replayed: false, op };
    });

    if (init.replayed) return init.response;
    const op = init.op;
    let haltedUnresolved = false;

    try {
      const prep = this.store.transactionSync(() => {
        const nowMs = this._assertGuardOwnershipTx(op, true);
        const today = this._utcDay(nowMs);
        const purged = this.store.run("DELETE FROM publications WHERE state = 'retired' AND utc_day < ?", [today]).changes;

        const ttlMs = this.config.retentionTtlHours * 3600000;
        const activeRows = this.store.all("SELECT * FROM publications WHERE state != 'retired' ORDER BY id ASC");
        const candidates = [];
        for (const r of activeRows) {
          if (nowMs - Date.parse(r.reserved_at) < ttlMs) continue;
          if (r.state !== STATES.PUBLISHED || !r.telegram_message_id) {
            throw new CoordinatorError('RECONCILE_UNCERTAIN_DELIVERY_BEFORE_RETENTION', 409);
          }
          if (this.config.protectedMessageIds.has(String(r.telegram_message_id))) {
            throw new CoordinatorError('PROTECTED_MESSAGE_ID', 403);
          }
          candidates.push(r);
          if (candidates.length >= boundedBatch) break;
        }
        return { purged, candidates };
      });

      const retiredIds = [];
      for (const r of prep.candidates) {
        this.store.transactionSync(() => {
          const nowMs = this._assertGuardOwnershipTx(op, true);
          const nowIso = new Date(nowMs).toISOString();
          const res = this.store.run(
            `UPDATE publications SET state = ?, operation_id = ?, generation = ?, updated_at = ?
             WHERE id = ? AND state = ?`,
            [STATES.DELETION_IN_PROGRESS, op.operationId, op.generation, nowIso, r.id, STATES.PUBLISHED]
          );
          if (res.changes !== 1) throw new CoordinatorError('STALE_OPERATION_REJECTED', 409);
          this.store.run(
            'UPDATE mutation_guard SET external_io_dispatched = 1 WHERE singleton_id = 1 AND active_operation_id = ? AND generation = ?',
            [op.operationId, op.generation]
          );
        });

        this._activeExternalOpId = op.operationId;
        try {
          await this.telegram.deleteMessage(r.telegram_message_id);
        } catch (err) {
          this.store.transactionSync(() => {
            this.transitionPublicationTx(r.id, STATES.DELETION_IN_PROGRESS, STATES.RECONCILIATION_REQUIRED, op);
            this._markGuardUnresolvedTx(op, err.code || 'TELEGRAM_DELETE_UNCERTAIN');
            this._completeIdempotentRequest(requestId, 'unresolved', 502, { error: err.code || 'TELEGRAM_DELETE_UNCERTAIN', row_id: r.id });
          });
          haltedUnresolved = true;
          throw new CoordinatorError(err.code || 'TELEGRAM_DELETE_UNCERTAIN', err.code === 'PROTECTED_MESSAGE_ID' ? 403 : 502);
        } finally {
          if (this._activeExternalOpId === op.operationId) this._activeExternalOpId = null;
        }

        try {
          if (hooks.failDeletePersist) throw new CoordinatorError('DELETE_PERSIST_FAILED', 500);
          this.store.transactionSync(() => {
            this.transitionPublicationTx(r.id, STATES.DELETION_IN_PROGRESS, STATES.RETIRED, op, {
              eraseSourceFields: true
            });
          });
          retiredIds.push(r.id);
        } catch (err) {
          try {
            this.store.transactionSync(() => {
              this.transitionPublicationTx(r.id, STATES.DELETION_IN_PROGRESS, STATES.RECONCILIATION_REQUIRED, op);
              this._markGuardUnresolvedTx(op, err.code || 'DELETE_PERSIST_FAILED');
              this._completeIdempotentRequest(requestId, 'unresolved', 500, { error: err.code || 'DELETE_PERSIST_FAILED', row_id: r.id });
            });
          } catch {}
          haltedUnresolved = true;
          throw err;
        }
      }

      const body = { ok: true, operation_id: op.operationId, purged_retired_rows: prep.purged, retired_ids: retiredIds };
      this.store.transactionSync(() => {
        this._completeIdempotentRequest(requestId, 'completed', 200, body);
        this._releaseGuardTx(op);
      });
      return { replayed: false, httpStatus: 200, body };
    } catch (err) {
      if (!haltedUnresolved) {
        try {
          this.store.transactionSync(() => {
            const g = this.store.get('SELECT external_io_dispatched, unresolved_reason FROM mutation_guard WHERE singleton_id = 1');
            if (g && g.external_io_dispatched === 0 && !g.unresolved_reason) {
              this._completeIdempotentRequest(requestId, 'completed', err.status || 500, { error: err.code || 'COORDINATOR_ERROR' });
              this._releaseGuardTx(op);
            }
          });
        } catch {}
      }
      throw err;
    }
  }

  reconcile({
    requestId,
    ownerId,
    payloadHash,
    rowId,
    expectedOperationId,
    expectedGeneration,
    expectedState,
    targetState,
    telegramMessageId,
    verificationNote,
    operatorConfirmedProcessHalted = false
  }) {
    // Refuse reconciliation immediately if an external operation is actively executing in-process.
    if (this._activeExternalOpId !== null) {
      throw new CoordinatorError('RECONCILIATION_BLOCKED_ACTIVE_EXECUTION', 409);
    }
    if (!Number.isSafeInteger(rowId) || rowId < 1) throw new CoordinatorError('INVALID_ROW_ID', 400);
    if (typeof expectedOperationId !== 'string' || !expectedOperationId.trim()) throw new CoordinatorError('EXPECTED_OPERATION_ID_REQUIRED', 400);
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1) throw new CoordinatorError('EXPECTED_GENERATION_REQUIRED', 400);
    if (![STATES.RESERVED, ...UNRESOLVED_STATES].includes(expectedState)) throw new CoordinatorError('INVALID_EXPECTED_STATE', 400);
    if (![STATES.PUBLISHED, STATES.RETIRED].includes(targetState)) throw new CoordinatorError('INVALID_RECONCILE_TARGET', 400);
    if (typeof verificationNote !== 'string' || verificationNote.trim().length < 12 || verificationNote.length > 500) {
      throw new CoordinatorError('VERIFICATION_NOTE_REQUIRED', 400);
    }

    const msgId = targetState === STATES.PUBLISHED ? String(telegramMessageId || '').trim() : null;
    if (targetState === STATES.PUBLISHED) {
      if (!/^[1-9][0-9]*$/.test(msgId)) throw new CoordinatorError('MESSAGE_ID_REQUIRED_FOR_PUBLISHED', 400);
      if (this.config.protectedMessageIds.has(msgId)) throw new CoordinatorError('PROTECTED_MESSAGE_ID', 403);
    }

    return this.store.transactionSync(() => {
      const nowMs = this.clock.now();
      const nowIso = new Date(nowMs).toISOString();
      this._checkRateLimit(nowMs);

      const idem = this._beginIdempotentRequest(requestId, 'admin:reconcile', payloadHash, nowMs);
      if (idem.replayed) return { replayed: true, ...idem };

      const row = this.store.get('SELECT * FROM publications WHERE id = ?', [rowId]);
      if (!row) throw new CoordinatorError('ROW_NOT_FOUND', 404);
      if (row.operation_id !== expectedOperationId || row.generation !== expectedGeneration || row.state !== expectedState) {
        throw new CoordinatorError('RECONCILIATION_PRECONDITION_FAILED', 409);
      }

      // Active in-flight states require explicit operator confirmation that the interrupted process halted
      if ([STATES.SEND_IN_PROGRESS, STATES.DELETION_IN_PROGRESS].includes(row.state) && operatorConfirmedProcessHalted !== true) {
        throw new CoordinatorError('PROCESS_HALT_CONFIRMATION_REQUIRED', 409);
      }

      if (targetState === STATES.PUBLISHED) {
        const dupMsg = this.store.get('SELECT id FROM publications WHERE telegram_message_id = ? AND id != ?', [msgId, rowId]);
        if (dupMsg) throw new CoordinatorError('DUPLICATE_TELEGRAM_MESSAGE_ID', 409);
      }

      const nextRowGen = row.generation + 1;
      let updateRes;
      if (targetState === STATES.PUBLISHED) {
        updateRes = this.store.run(
          `UPDATE publications
           SET state = ?, telegram_message_id = ?, publication_timestamp = ?, generation = ?, updated_at = ?
           WHERE id = ? AND state = ? AND operation_id = ? AND generation = ?`,
          [STATES.PUBLISHED, msgId, nowIso, nextRowGen, nowIso, rowId, expectedState, expectedOperationId, expectedGeneration]
        );
      } else {
        updateRes = this.store.run(
          `UPDATE publications
           SET post_id = NULL, article_key = NULL, telegram_message_id = NULL, publication_timestamp = NULL,
               state = ?, generation = ?, updated_at = ?
           WHERE id = ? AND state = ? AND operation_id = ? AND generation = ?`,
          [STATES.RETIRED, nextRowGen, nowIso, rowId, expectedState, expectedOperationId, expectedGeneration]
        );
      }
      if (updateRes.changes !== 1) throw new CoordinatorError('RECONCILIATION_PRECONDITION_FAILED', 409);

      // Record durable immutable reconciliation audit entry
      this.store.run(
        `INSERT INTO reconciliation_audit
          (request_id, owner_id, row_id, operation_id, expected_generation, from_state, to_state, telegram_message_id, verification_note, reconciled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [requestId, ownerId, rowId, expectedOperationId, expectedGeneration, expectedState, targetState, msgId, verificationNote.trim(), nowIso]
      );

      // Update ONLY the specific reconciled operation's unresolved idempotency record
      this.store.run(
        "UPDATE idempotency_requests SET status = 'completed' WHERE request_id = ? AND status = 'unresolved'",
        [expectedOperationId]
      );

      // Release mutation_guard ONLY when zero unresolved rows remain, bumping generation to invalidate any late ack
      const remaining = this.store.get(
        `SELECT COUNT(*) AS c FROM publications WHERE state IN ('reserved','send_in_progress','uncertain_delivery','deletion_in_progress','reconciliation_required')`
      ).c;
      if (remaining === 0) {
        this.store.run(
          `UPDATE mutation_guard
           SET active_operation_id = NULL, owner_id = NULL, operation_type = NULL,
               generation = generation + 1, started_at = 0, expires_at = 0,
               external_io_dispatched = 0, unresolved_reason = NULL
           WHERE singleton_id = 1`
        );
      }

      const body = {
        ok: true,
        row_id: rowId,
        operation_id: expectedOperationId,
        from_state: expectedState,
        state: targetState,
        remaining_unresolved: remaining
      };
      this._completeIdempotentRequest(requestId, 'completed', 200, body);
      return { replayed: false, httpStatus: 200, body };
    });
  }

  cleanupCloudQa({ requestId, ownerId, payloadHash }) {
    if (this.config.transportMode !== 'cloud_qa_mock' || this.config.allowRealContent) {
      throw new CoordinatorError('QA_CLEANUP_NOT_ALLOWED', 403);
    }
    if (this._activeExternalOpId !== null) {
      throw new CoordinatorError('RECONCILIATION_BLOCKED_ACTIVE_EXECUTION', 409);
    }
    return this.store.transactionSync(() => {
      const nowMs = this.clock.now();
      this._checkRateLimit(nowMs);
      const idem = this._beginIdempotentRequest(requestId, 'admin:qa_cleanup', payloadHash, nowMs);
      if (idem.replayed) return { replayed: true, ...idem };

      const guard = this.store.get('SELECT active_operation_id FROM mutation_guard WHERE singleton_id = 1');
      const unresolved = this.store.get(
        `SELECT COUNT(*) AS c FROM publications WHERE state IN ('reserved','send_in_progress','uncertain_delivery','deletion_in_progress','reconciliation_required')`
      ).c;
      if (guard.active_operation_id || unresolved > 0) {
        throw new CoordinatorError('UNRESOLVED_OPERATION_BLOCKS_MUTATION', 409);
      }

      const removedRows = this.store.run(
        "DELETE FROM publications WHERE post_id LIKE 'techmeme:000000/p9%' OR state = 'retired'"
      ).changes;
      const body = { ok: true, removed_qa_rows: removedRows, transport_mode: this.config.transportMode };
      this._completeIdempotentRequest(requestId, 'completed', 200, body);
      return { replayed: false, httpStatus: 200, body };
    });
  }

  async deleteSyntheticQaMessage({ requestId, ownerId, payloadHash, postId, telegramMessageId, verificationNote }) {
    if (this.config.allowRealContent) {
      throw new CoordinatorError('SYNTHETIC_QA_DELETE_DISABLED', 403);
    }
    if (typeof postId !== 'string' || !lookupManifestFixture(postId)) {
      throw new CoordinatorError('UNAUTHORIZED_SYNTHETIC_FIXTURE', 403);
    }
    if (typeof verificationNote !== 'string' || verificationNote.trim().length < 8 || verificationNote.length > 500) {
      throw new CoordinatorError('VERIFICATION_NOTE_REQUIRED', 400);
    }
    const expectedMsgId = telegramMessageId !== undefined && telegramMessageId !== null ? String(telegramMessageId).trim() : null;
    if (expectedMsgId && this.config.protectedMessageIds.has(expectedMsgId)) {
      throw new CoordinatorError('PROTECTED_MESSAGE_ID', 403);
    }

    const startNow = this.clock.now();
    const init = this.store.transactionSync(() => {
      this._checkRateLimit(startNow);
      const idem = this._beginIdempotentRequest(requestId, 'admin:delete_synthetic_qa', payloadHash, startNow);
      if (idem.replayed) return { replayed: true, response: idem };
      const op = this._acquireGuardTx(ownerId, 'admin_delete_synthetic_qa', requestId, startNow);
      return { replayed: false, op };
    });

    if (init.replayed) return init.response;
    const op = init.op;
    let haltedUnresolved = false;

    try {
      const target = this.store.transactionSync(() => {
        const nowMs = this._assertGuardOwnershipTx(op, true);
        const nowIso = new Date(nowMs).toISOString();
        const row = this.store.get('SELECT * FROM publications WHERE post_id = ?', [postId]);
        if (!row) throw new CoordinatorError('ROW_NOT_FOUND', 404);
        if (row.state !== STATES.PUBLISHED || !row.telegram_message_id) {
          throw new CoordinatorError('ROW_NOT_DELETABLE', 409);
        }
        const msgId = String(row.telegram_message_id);
        if (this.config.protectedMessageIds.has(msgId)) {
          throw new CoordinatorError('PROTECTED_MESSAGE_ID', 403);
        }
        if (expectedMsgId && expectedMsgId !== msgId) {
          throw new CoordinatorError('MESSAGE_ID_MISMATCH', 409);
        }
        const res = this.store.run(
          `UPDATE publications SET state = ?, operation_id = ?, generation = ?, updated_at = ?
           WHERE id = ? AND state = ?`,
          [STATES.DELETION_IN_PROGRESS, op.operationId, op.generation, nowIso, row.id, STATES.PUBLISHED]
        );
        if (res.changes !== 1) throw new CoordinatorError('STALE_OPERATION_REJECTED', 409);
        this.store.run(
          'UPDATE mutation_guard SET external_io_dispatched = 1 WHERE singleton_id = 1 AND active_operation_id = ? AND generation = ?',
          [op.operationId, op.generation]
        );
        return { rowId: row.id, messageId: msgId };
      });

      this._activeExternalOpId = op.operationId;
      try {
        await this.telegram.deleteMessage(target.messageId);
      } catch (err) {
        this.store.transactionSync(() => {
          this.transitionPublicationTx(target.rowId, STATES.DELETION_IN_PROGRESS, STATES.RECONCILIATION_REQUIRED, op);
          this._markGuardUnresolvedTx(op, err.code || 'TELEGRAM_DELETE_UNCERTAIN');
          this._completeIdempotentRequest(requestId, 'unresolved', 502, { error: err.code || 'TELEGRAM_DELETE_UNCERTAIN', row_id: target.rowId });
        });
        haltedUnresolved = true;
        throw new CoordinatorError(err.code || 'TELEGRAM_DELETE_UNCERTAIN', err.code === 'PROTECTED_MESSAGE_ID' ? 403 : 502);
      } finally {
        if (this._activeExternalOpId === op.operationId) this._activeExternalOpId = null;
      }

      const body = { ok: true, row_id: target.rowId, post_id: postId, deleted_telegram_message_id: target.messageId, state: STATES.RETIRED };
      this.store.transactionSync(() => {
        const nowMs = this._assertGuardOwnershipTx(op, true);
        const nowIso = new Date(nowMs).toISOString();
        const res = this.store.run(
          `UPDATE publications
           SET post_id = NULL, article_key = NULL, telegram_message_id = NULL, publication_timestamp = NULL,
               state = ?, updated_at = ?
           WHERE id = ? AND state = ? AND operation_id = ? AND generation = ?`,
          [STATES.RETIRED, nowIso, target.rowId, STATES.DELETION_IN_PROGRESS, op.operationId, op.generation]
        );
        if (res.changes !== 1) throw new CoordinatorError('DELETE_PERSIST_FAILED', 500);
        this.store.run(
          `INSERT INTO reconciliation_audit (
             request_id, owner_id, row_id, operation_id, expected_generation,
             from_state, to_state, telegram_message_id, verification_note, reconciled_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [requestId, ownerId, target.rowId, op.operationId, op.generation, STATES.PUBLISHED, STATES.RETIRED, target.messageId, verificationNote.trim(), nowIso]
        );
        this._completeIdempotentRequest(requestId, 'completed', 200, body);
        this._releaseGuardTx(op);
      });
      return { replayed: false, httpStatus: 200, body };
    } catch (err) {
      if (!haltedUnresolved) {
        try {
          this.store.transactionSync(() => {
            const g = this.store.get('SELECT external_io_dispatched, unresolved_reason FROM mutation_guard WHERE singleton_id = 1');
            if (g && g.external_io_dispatched === 0 && !g.unresolved_reason) {
              this._completeIdempotentRequest(requestId, 'completed', err.status || 500, { error: err.code || 'COORDINATOR_ERROR' });
              this._releaseGuardTx(op);
            }
          });
        } catch {}
      }
      throw err;
    }
  }

  async takedownPublication({ requestId, ownerId, payloadHash, rowId, telegramMessageId, reason, verificationNote }) {
    const ALLOWED_REASONS = new Set(['upstream_retraction', 'publisher_request', 'owner_takedown', 'policy_removal']);
    const id = Number(rowId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new CoordinatorError('INVALID_ROW_ID', 400);
    }
    const expectedMsgId = typeof telegramMessageId === 'string' || typeof telegramMessageId === 'number'
      ? String(telegramMessageId).trim()
      : '';
    if (!/^[1-9][0-9]{0,18}$/.test(expectedMsgId)) {
      throw new CoordinatorError('INVALID_TELEGRAM_MESSAGE_ID', 400);
    }
    if (this.config.protectedMessageIds.has(expectedMsgId)) {
      throw new CoordinatorError('PROTECTED_MESSAGE_ID', 403);
    }
    if (typeof reason !== 'string' || !ALLOWED_REASONS.has(reason)) {
      throw new CoordinatorError('INVALID_TAKEDOWN_REASON', 400);
    }
    if (typeof verificationNote !== 'string' || verificationNote.trim().length < 8 || verificationNote.length > 500) {
      throw new CoordinatorError('VERIFICATION_NOTE_REQUIRED', 400);
    }

    const startNow = this.clock.now();
    const init = this.store.transactionSync(() => {
      this._checkRateLimit(startNow);
      const idem = this._beginIdempotentRequest(requestId, 'admin:takedown', payloadHash, startNow);
      if (idem.replayed) return { replayed: true, response: idem };
      const op = this._acquireGuardTx(ownerId, 'admin_takedown', requestId, startNow);
      return { replayed: false, op };
    });

    if (init.replayed) return init.response;
    const op = init.op;
    let haltedUnresolved = false;

    try {
      const target = this.store.transactionSync(() => {
        const nowMs = this._assertGuardOwnershipTx(op, true);
        const nowIso = new Date(nowMs).toISOString();
        const row = this.store.get('SELECT * FROM publications WHERE id = ?', [id]);
        if (!row) throw new CoordinatorError('ROW_NOT_FOUND', 404);
        if (row.state !== STATES.PUBLISHED || !row.telegram_message_id) {
          throw new CoordinatorError('ROW_NOT_DELETABLE', 409);
        }
        const msgId = String(row.telegram_message_id);
        if (this.config.protectedMessageIds.has(msgId)) {
          throw new CoordinatorError('PROTECTED_MESSAGE_ID', 403);
        }
        if (msgId !== expectedMsgId) {
          throw new CoordinatorError('MESSAGE_ID_MISMATCH', 409);
        }
        const res = this.store.run(
          `UPDATE publications SET state = ?, operation_id = ?, generation = ?, updated_at = ?
           WHERE id = ? AND state = ?`,
          [STATES.DELETION_IN_PROGRESS, op.operationId, op.generation, nowIso, row.id, STATES.PUBLISHED]
        );
        if (res.changes !== 1) throw new CoordinatorError('STALE_OPERATION_REJECTED', 409);
        this.store.run(
          'UPDATE mutation_guard SET external_io_dispatched = 1 WHERE singleton_id = 1 AND active_operation_id = ? AND generation = ?',
          [op.operationId, op.generation]
        );
        return { rowId: row.id, messageId: msgId };
      });

      this._activeExternalOpId = op.operationId;
      try {
        await this.telegram.deleteMessage(target.messageId);
      } catch (err) {
        this.store.transactionSync(() => {
          this.transitionPublicationTx(target.rowId, STATES.DELETION_IN_PROGRESS, STATES.RECONCILIATION_REQUIRED, op);
          this._markGuardUnresolvedTx(op, err.code || 'TELEGRAM_DELETE_UNCERTAIN');
          this._completeIdempotentRequest(requestId, 'unresolved', 502, { error: err.code || 'TELEGRAM_DELETE_UNCERTAIN', row_id: target.rowId });
        });
        haltedUnresolved = true;
        throw new CoordinatorError(err.code || 'TELEGRAM_DELETE_UNCERTAIN', err.code === 'PROTECTED_MESSAGE_ID' ? 403 : 502);
      } finally {
        if (this._activeExternalOpId === op.operationId) this._activeExternalOpId = null;
      }

      const body = { ok: true, row_id: target.rowId, deleted_telegram_message_id: target.messageId, reason, state: STATES.RETIRED };
      this.store.transactionSync(() => {
        const nowMs = this._assertGuardOwnershipTx(op, true);
        const nowIso = new Date(nowMs).toISOString();
        const res = this.store.run(
          `UPDATE publications
           SET post_id = NULL, article_key = NULL, telegram_message_id = NULL, publication_timestamp = NULL,
               state = ?, updated_at = ?
           WHERE id = ? AND state = ? AND operation_id = ? AND generation = ?`,
          [STATES.RETIRED, nowIso, target.rowId, STATES.DELETION_IN_PROGRESS, op.operationId, op.generation]
        );
        if (res.changes !== 1) throw new CoordinatorError('DELETE_PERSIST_FAILED', 500);
        this.store.run(
          `INSERT INTO reconciliation_audit (
             request_id, owner_id, row_id, operation_id, expected_generation,
             from_state, to_state, telegram_message_id, verification_note, reconciled_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [requestId, ownerId, target.rowId, op.operationId, op.generation, STATES.PUBLISHED, STATES.RETIRED, target.messageId, `[${reason}] ${verificationNote.trim()}`, nowIso]
        );
        this._completeIdempotentRequest(requestId, 'completed', 200, body);
        this._releaseGuardTx(op);
      });
      return { replayed: false, httpStatus: 200, body };
    } catch (err) {
      if (!haltedUnresolved) {
        try {
          this.store.transactionSync(() => {
            const g = this.store.get('SELECT external_io_dispatched, unresolved_reason FROM mutation_guard WHERE singleton_id = 1');
            if (g && g.external_io_dispatched === 0 && !g.unresolved_reason) {
              this._completeIdempotentRequest(requestId, 'completed', err.status || 500, { error: err.code || 'COORDINATOR_ERROR' });
              this._releaseGuardTx(op);
            }
          });
        } catch {}
      }
      throw err;
    }
  }

  getStatus() {
    return this.store.transactionSync(() => {
      const nowMs = this.clock.now();
      const today = this._utcDay(nowMs);
      const guard = this.store.get('SELECT active_operation_id, operation_type, generation, external_io_dispatched, unresolved_reason FROM mutation_guard WHERE singleton_id = 1');
      const todayUsed = this.store.get('SELECT COUNT(*) AS c FROM publications WHERE utc_day = ?', [today]).c;
      const unresolvedCount = this.store.get(
        `SELECT COUNT(*) AS c FROM publications WHERE state IN ('reserved','send_in_progress','uncertain_delivery','deletion_in_progress','reconciliation_required')`
      ).c;
      const totalRows = this.store.get('SELECT COUNT(*) AS c FROM publications').c;
      const status = {
        ok: true,
        transport_mode: this.config.transportMode,
        strict_synthetic_manifest: this.config.strictSyntheticManifest,
        utc_day: today,
        daily_budget_used: todayUsed,
        daily_budget_limit: this.config.maxPostsPerDay,
        remaining_daily_budget: Math.max(0, this.config.maxPostsPerDay - todayUsed),
        max_posts_per_cycle: this.config.maxPostsPerCycle,
        max_candidates_per_request: this.config.maxCandidatesPerRequest,
        allow_real_content: this.config.allowRealContent,
        operating_window: this.config.operatingWindow ? {
          mode: this.config.operatingWindow.mode,
          start_at_utc: this.config.operatingWindow.startUtc,
          publish_end_at_utc: this.config.operatingWindow.publishEndUtc,
          maintenance_end_at_utc: this.config.operatingWindow.maintenanceEndUtc,
          publish_active: nowMs >= this.config.operatingWindow.startMs && nowMs < this.config.operatingWindow.publishEndMs,
          maintenance_active: nowMs >= this.config.operatingWindow.startMs && nowMs < this.config.operatingWindow.maintenanceEndMs
        } : null,
        unresolved_count: unresolvedCount,
        total_rows: totalRows,
        mutation_guard: {
          locked: !!guard.active_operation_id,
          operation_type: guard.operation_type,
          generation: guard.generation,
          external_io_dispatched: guard.external_io_dispatched === 1,
          unresolved_reason: guard.unresolved_reason
        }
      };
      if (this.config.transportMode === 'cloud_qa_mock') {
        const mock = this.store.get('SELECT send_count, delete_count, next_message_id, last_operation_at FROM cloud_mock_metrics WHERE singleton_id = 1');
        const auditCount = this.store.get('SELECT COUNT(*) AS c FROM reconciliation_audit').c;
        status.mock_metrics = mock ? {
          send_count: mock.send_count,
          delete_count: mock.delete_count,
          next_message_id: mock.next_message_id,
          last_operation_at: mock.last_operation_at,
          reconciliation_audit_count: auditCount
        } : null;
      }
      return status;
    });
  }
}
