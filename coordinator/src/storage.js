// SQLite storage adapter supporting both Cloudflare Durable Object SQL API (ctx.storage.sql + transactionSync)
// and Node.js built-in node:sqlite DatabaseSync for unit tests.
// Schema v2 adds route_scope to idempotency_requests, UNIQUE index on telegram_message_id, and reconciliation_audit.

export class StorageError extends Error {
  constructor(code = 'COORDINATOR_STORAGE_UNAVAILABLE') {
    super(code);
    this.code = code;
    this.status = 503;
  }
}

const SCHEMA_V1 = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS mutation_guard (
    singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
    active_operation_id TEXT,
    owner_id TEXT,
    operation_type TEXT,
    generation INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL DEFAULT 0,
    external_io_dispatched INTEGER NOT NULL DEFAULT 0,
    unresolved_reason TEXT
  )`,
  `INSERT OR IGNORE INTO mutation_guard
    (singleton_id, active_operation_id, owner_id, operation_type, generation, started_at, expires_at, external_io_dispatched, unresolved_reason)
    VALUES (1, NULL, NULL, NULL, 0, 0, 0, 0, NULL)`,
  `CREATE TABLE IF NOT EXISTS publications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id TEXT UNIQUE,
    article_key TEXT UNIQUE,
    reserved_at TEXT NOT NULL,
    utc_day TEXT NOT NULL,
    state TEXT NOT NULL,
    operation_id TEXT,
    generation INTEGER NOT NULL,
    telegram_message_id TEXT,
    publication_timestamp TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_publications_utc_day ON publications(utc_day)`,
  `CREATE INDEX IF NOT EXISTS idx_publications_state ON publications(state)`,
  `CREATE TABLE IF NOT EXISTS idempotency_requests (
    request_id TEXT PRIMARY KEY,
    route_scope TEXT NOT NULL DEFAULT 'routine:publish',
    payload_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    http_status INTEGER,
    response_json TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rate_limits (
    window_minute INTEGER PRIMARY KEY,
    request_count INTEGER NOT NULL
  )`
];

const SCHEMA_V2 = [
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_publications_telegram_message_id
   ON publications(telegram_message_id) WHERE telegram_message_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS reconciliation_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL UNIQUE,
    owner_id TEXT NOT NULL,
    row_id INTEGER NOT NULL,
    operation_id TEXT NOT NULL,
    expected_generation INTEGER NOT NULL,
    from_state TEXT NOT NULL,
    to_state TEXT NOT NULL,
    telegram_message_id TEXT,
    verification_note TEXT NOT NULL,
    reconciled_at TEXT NOT NULL
  )`
];

const SCHEMA_V3 = [
  `CREATE TABLE IF NOT EXISTS cloud_mock_metrics (
    singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
    send_count INTEGER NOT NULL DEFAULT 0,
    delete_count INTEGER NOT NULL DEFAULT 0,
    next_message_id INTEGER NOT NULL DEFAULT 10001,
    last_operation_at TEXT
  )`,
  `INSERT OR IGNORE INTO cloud_mock_metrics (singleton_id, send_count, delete_count, next_message_id, last_operation_at)
   VALUES (1, 0, 0, 10001, NULL)`
];

export function wrapDurableObjectStorage(storage) {
  return {
    transactionSync(fn) {
      try {
        return storage.transactionSync(fn);
      } catch (err) {
        if (err?.code || err?.status) throw err;
        throw new StorageError('COORDINATOR_STORAGE_UNAVAILABLE');
      }
    },
    run(sql, params = []) {
      const cursor = storage.sql.exec(sql, ...params);
      const meta = storage.sql.exec('SELECT changes() AS changes, last_insert_rowid() AS lastId').one();
      return {
        changes: Number(meta.changes ?? cursor.rowsWritten ?? 0),
        lastInsertRowid: Number(meta.lastId ?? 0)
      };
    },
    get(sql, params = []) {
      const rows = storage.sql.exec(sql, ...params).toArray();
      return rows.length ? rows[0] : null;
    },
    all(sql, params = []) {
      return storage.sql.exec(sql, ...params).toArray();
    },
    exec(sql) {
      storage.sql.exec(sql);
    }
  };
}

export function wrapNodeSqlite(db) {
  return {
    transactionSync(fn) {
      try {
        db.exec('BEGIN IMMEDIATE');
      } catch {
        throw new StorageError('COORDINATOR_STORAGE_UNAVAILABLE');
      }
      try {
        const res = fn();
        db.exec('COMMIT');
        return res;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        if (err?.code || err?.status) throw err;
        throw new StorageError('COORDINATOR_STORAGE_UNAVAILABLE');
      }
    },
    run(sql, params = []) {
      const info = db.prepare(sql).run(...params);
      return { changes: Number(info.changes ?? 0), lastInsertRowid: Number(info.lastInsertRowid ?? 0) };
    },
    get(sql, params = []) {
      return db.prepare(sql).get(...params) || null;
    },
    all(sql, params = []) {
      return db.prepare(sql).all(...params);
    },
    exec(sql) {
      db.exec(sql);
    }
  };
}

export function migrateSchema(store, nowMs = Date.now()) {
  store.transactionSync(() => {
    const nowIso = new Date(nowMs).toISOString();
    for (const stmt of SCHEMA_V1) store.exec(stmt);
    if (!store.get('SELECT version FROM schema_migrations WHERE version = 1')) {
      store.run('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)', [1, nowIso]);
    }
    if (!store.get('SELECT version FROM schema_migrations WHERE version = 2')) {
      // Backfill route_scope column if upgrading an existing v1 table
      const cols = store.all('PRAGMA table_info(idempotency_requests)');
      if (!cols.some(c => c.name === 'route_scope')) {
        store.exec("ALTER TABLE idempotency_requests ADD COLUMN route_scope TEXT NOT NULL DEFAULT 'routine:publish'");
      }
      for (const stmt of SCHEMA_V2) store.exec(stmt);
      store.run('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)', [2, nowIso]);
    }
    if (!store.get('SELECT version FROM schema_migrations WHERE version = 3')) {
      for (const stmt of SCHEMA_V3) store.exec(stmt);
      store.run('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)', [3, nowIso]);
    }
  });
}
