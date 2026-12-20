import Database from "better-sqlite3";
import { randomBytes } from "crypto";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import NodeCache from "node-cache";
import logger from "../utils/logger.js";
import { config } from "../config.js";
import { safeCacheSet } from "../utils/cache.js";
import { redactWebhookUrl } from "../utils/log-redaction.js";
import {
  getSqliteSchemaManagerFailureMonitor,
} from "./sqlite_schema_manager.js";
import {
  PLATFORM_STATS_SCHEMA,
  affectsPlatformStats,
  deleteEventsWithStats,
  readPlatformTotals,
  rebuildPlatformStats,
  refreshPlatformStats,
  type PlatformTotals,
} from "./platform-stats.js";
import { jobStateCache, invalidateJobState } from "./job-state-cache.js";
import {
  encodeWalletJobsCursor,
  decodeWalletJobsCursor,
} from "../utils/wallet-cursor.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let dbInstance: Database.Database | null = null;
let dbFilePath: string | null = null;
let lastPreMigrationBackupPath: string | null = null;

const MAX_PRE_MIGRATION_BACKUPS = 2;

export function resolveDbFilePath(): string {
  if (dbFilePath) return dbFilePath;
  dbFilePath = process.env.DB_PATH || path.join(__dirname, "../../data/escrow.db");
  return dbFilePath;
}

export function getDb(): Database.Database {
  if (dbInstance) return dbInstance;

  const dbPath = resolveDbFilePath();
  const dataDir = path.dirname(dbPath);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  dbInstance = new Database(dbPath);
  // Must precede table creation to take effect on a new file (#871).
  dbInstance.pragma("auto_vacuum = INCREMENTAL");
  dbInstance.pragma("journal_mode = WAL");
  return dbInstance;
}

// For tests - allows injecting an in-memory db
export function setDb(newDb: Database.Database, filePath?: string | null) {
  dbInstance = newDb;
  if (filePath !== undefined) {
    dbFilePath = filePath;
  }
}

/**
 * Close the active connection and drop the cached instance.
 *
 * Importing this module used to open a connection as a side effect, so every
 * test file that touched it leaked a SQLite file handle and Jest had to force
 * workers to exit. The connection is now opened lazily by `getDb()`, and this
 * lets test teardown release it.
 */
export function closeDb(): void {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch (err) {
      logger.warn("Failed to close database connection", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      dbInstance = null;
    }
  }
  dbFilePath = null;
  lastPreMigrationBackupPath = null;
}

export function getLastPreMigrationBackupPath(): string | null {
  return lastPreMigrationBackupPath;
}

function prunePreMigrationBackups(dbPath: string): void {
  try {
    const dir = path.dirname(dbPath);
    const base = path.basename(dbPath);
    const backups = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(`${base}.pre-v`) && name.endsWith(".bak"))
      .map((name) => {
        const full = path.join(dir, name);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of backups.slice(MAX_PRE_MIGRATION_BACKUPS)) {
      fs.rmSync(stale.full, { force: true });
    }
  } catch (err) {
    logger.warn("Failed to prune pre-migration backups", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function createPreMigrationBackup(database: Database.Database, nextVersion: number): void {
  const dbPath = resolveDbFilePath();
  if (!dbPath || dbPath === ":memory:" || path.basename(dbPath) === ":memory:") {
    return;
  }
  const backupPath = `${dbPath}.pre-v${nextVersion}.bak`;
  try {
    // Synchronous snapshot: better-sqlite3's backup() is async and would race
    // the migrations it is meant to protect.
    fs.writeFileSync(backupPath, database.serialize());
    lastPreMigrationBackupPath = backupPath;
    logger.info("Created pre-migration SQLite backup", {
      backupPath,
      nextVersion,
    });
    prunePreMigrationBackups(dbPath);
  } catch (err) {
    logger.warn("Failed to create pre-migration SQLite backup", {
      backupPath,
      nextVersion,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

const JOBS_BY_WALLET_CACHE_TTL_S = parseInt(
  process.env.JOBS_BY_WALLET_CACHE_TTL_S || "60",
  10,
);
const jobsByWalletCache = new NodeCache({
  stdTTL: JOBS_BY_WALLET_CACHE_TTL_S,
  useClones: false,
  maxKeys: config.cacheMaxKeys,
});
const inFlightJobsByWalletRequests = new Map<string, Promise<PaginatedJobs>>();

export function resetJobsByWalletCache(): void {
  jobsByWalletCache.flushAll();
  inFlightJobsByWalletRequests.clear();
}

/**
 * Invalidate jobs-by-wallet cache entries for specific addresses, or all entries
 * if no addresses are passed.
 */
export function invalidateJobsByWalletCache(addresses?: string[]): void {
  if (!addresses || addresses.length === 0) {
    resetJobsByWalletCache();
    return;
  }
  const allKeys = jobsByWalletCache.keys();
  for (const rawAddress of addresses) {
    if (!rawAddress || typeof rawAddress !== "string") continue;
    const prefix = `${rawAddress.trim().toLowerCase()}::`;
    for (const key of allKeys) {
      if (key.startsWith(prefix)) {
        jobsByWalletCache.del(key);
      }
    }
    // Also remove from inFlightJobsByWalletRequests if pending
    for (const key of inFlightJobsByWalletRequests.keys()) {
      if (key.startsWith(prefix)) {
        inFlightJobsByWalletRequests.delete(key);
      }
    }
  }
}

function extractAddressesFromEvents(events: EventRow[]): string[] {
  const addresses = new Set<string>();
  for (const ev of events) {
    const type = (ev.eventType || "").toLowerCase();
    if (
      type === "init" ||
      type === "initialized" ||
      type === "funded" ||
      type === "dispute_raised" ||
      type === "dispute_resolved" ||
      type === "partial_release" ||
      type === "approved" ||
      type === "delivered" ||
      type === "add_milestone" ||
      type === "ms_add" ||
      type === "milestone_add" ||
      type === "milestone_added" ||
      type === "reduce_milestone" ||
      type === "ms_reduce" ||
      type === "milestone_reduce" ||
      type === "milestone_reduced"
    ) {
      try {
        const data = JSON.parse(ev.dataJson) as Record<string, unknown>;
        if (typeof data.client === "string") addresses.add(data.client);
        if (typeof data.freelancer === "string") addresses.add(data.freelancer);
        if (typeof data.arbiter === "string") addresses.add(data.arbiter);
      } catch {
        // Ignore unparseable data_json
      }
    }
  }
  return Array.from(addresses);
}

/**
 * Index names used by the indexer_runner execution loop – validated via
 * EXPLAIN QUERY PLAN (#250).
 */
export const INDEXER_RUNNER_INDEXES = {
  monitoredContractsActive: "idx_monitored_contracts_active",
  eventsCreatedAt: "idx_events_created_at",
} as const;

/** Index names created by the schema-manager migration (#259). */
// ---------------------------------------------------------------------------
// Migration manager (#84)
// ---------------------------------------------------------------------------
// Each migration has a unique integer version and a SQL string to execute.
// The schema_migrations table tracks which versions have been applied.
// Migrations run inside a transaction so a failed migration is fully rolled back.

interface Migration {
  version: number;
  description: string;
  /** SQL to execute, or a function for steps that must inspect the schema. */
  up: string | ((database: Database.Database) => void);
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    description: "create events and indexer_state tables",
    up: `
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        ledger_sequence INTEGER NOT NULL,
        timestamp INTEGER NOT NULL,
        data_json TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(contract_id, ledger_sequence, event_type)
      );

      CREATE TABLE IF NOT EXISTS indexer_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      INSERT OR IGNORE INTO indexer_state (key, value) VALUES ('last_ledger_sequence', '0');
    `,
  },
  {
    version: 2,
    description: "create monitored_contracts table",
    up: `
      CREATE TABLE IF NOT EXISTS monitored_contracts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id TEXT NOT NULL UNIQUE,
        label TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        registered_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `,
  },
  {
    version: 3,
    description: "add indexes for query optimization",
    up: `
      CREATE INDEX IF NOT EXISTS idx_events_contract_id
        ON events (contract_id);

      CREATE INDEX IF NOT EXISTS idx_events_ledger_sequence
        ON events (ledger_sequence);

      CREATE INDEX IF NOT EXISTS idx_events_contract_ledger
        ON events (contract_id, ledger_sequence);

      CREATE INDEX IF NOT EXISTS idx_events_contract_type
        ON events (contract_id, event_type);

      CREATE INDEX IF NOT EXISTS idx_webhook_subscriptions_contract
        ON webhook_subscriptions (contract_id);
    `,
  },
  {
    version: 4,
    description: "add ledger_range_tracker GROUP BY index (#295)",
    up: `
      CREATE INDEX IF NOT EXISTS idx_events_ledger_event_type
        ON events (ledger_sequence, event_type);
    `,
  },
  {
    version: 5,
    description: "add sqlite_schema_manager lookup indexes (#259)",
    up: `
      CREATE INDEX IF NOT EXISTS idx_monitored_contracts_active
        ON monitored_contracts (active);

      CREATE INDEX IF NOT EXISTS idx_events_created_at
        ON events (created_at);

      CREATE INDEX IF NOT EXISTS idx_events_contract_type_ledger
        ON events (contract_id, event_type, ledger_sequence);
    `,
  },
  {
    version: 6,
    description: "add sqlite_vacuum_cleaner lookup indexes (#344)",
    up: `
      CREATE INDEX IF NOT EXISTS idx_events_created_at
        ON events (created_at);

      CREATE INDEX IF NOT EXISTS idx_events_ledger_sequence
        ON events (ledger_sequence);

      CREATE INDEX IF NOT EXISTS idx_events_created_at_ledger
        ON events (created_at, ledger_sequence);

      CREATE INDEX IF NOT EXISTS idx_events_ledger_created_at
        ON events (ledger_sequence, created_at);
    `,
  },
  {
    version: 7,
    description: "add database_writer_pool write-path lookup indexes (#326)",
    up: `
      CREATE INDEX IF NOT EXISTS idx_webhook_subscriptions_webhook_url
        ON webhook_subscriptions (webhook_url);
    `,
  },
  {
    version: 8,
    description: "add event_type_filter lookup indexes (#276)",
    // The topic filter groups and filters by event_type. Migration 3 indexed
    // (contract_id, event_type), which cannot serve a bare event_type
    // predicate because event_type is not the leading column.
    up: `
      CREATE INDEX IF NOT EXISTS idx_events_event_type
        ON events (event_type);

      CREATE INDEX IF NOT EXISTS idx_events_contract_event_type
        ON events (contract_id, event_type);
    `,
  },
  {
    version: 9,
    description: "make events.timestamp nullable for missing ledger close times (#708)",
    // SQLite cannot drop NOT NULL in place, so rebuild the table. DROP TABLE
    // also drops its indexes, so every events index from v3-v8 is recreated.
    up: `
      CREATE TABLE events_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        ledger_sequence INTEGER NOT NULL,
        timestamp INTEGER,
        data_json TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(contract_id, ledger_sequence, event_type)
      );
      INSERT INTO events_new
        (id, contract_id, event_type, ledger_sequence, timestamp, data_json, created_at)
        SELECT id, contract_id, event_type, ledger_sequence, timestamp, data_json, created_at
        FROM events;
      DROP TABLE events;
      ALTER TABLE events_new RENAME TO events;

      CREATE INDEX IF NOT EXISTS idx_events_contract_id
        ON events (contract_id);
      CREATE INDEX IF NOT EXISTS idx_events_ledger_sequence
        ON events (ledger_sequence);
      CREATE INDEX IF NOT EXISTS idx_events_contract_ledger
        ON events (contract_id, ledger_sequence);
      CREATE INDEX IF NOT EXISTS idx_events_contract_type
        ON events (contract_id, event_type);
      CREATE INDEX IF NOT EXISTS idx_events_ledger_event_type
        ON events (ledger_sequence, event_type);
      CREATE INDEX IF NOT EXISTS idx_events_created_at
        ON events (created_at);
      CREATE INDEX IF NOT EXISTS idx_events_contract_type_ledger
        ON events (contract_id, event_type, ledger_sequence);
      CREATE INDEX IF NOT EXISTS idx_events_created_at_ledger
        ON events (created_at, ledger_sequence);
      CREATE INDEX IF NOT EXISTS idx_events_ledger_created_at
        ON events (ledger_sequence, created_at);
      CREATE INDEX IF NOT EXISTS idx_events_event_type
        ON events (event_type);
      CREATE INDEX IF NOT EXISTS idx_events_contract_event_type
        ON events (contract_id, event_type);
    `,
  },
  {
    version: 10,
    description: "create reconciliation_results table (#714)",
    up: `
      CREATE TABLE IF NOT EXISTS reconciliation_results (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id TEXT NOT NULL,
        token TEXT,
        inflow_total TEXT NOT NULL,
        outflow_total TEXT NOT NULL,
        expected_balance TEXT NOT NULL,
        onchain_balance TEXT,
        delta TEXT,
        status TEXT NOT NULL,
        error TEXT,
        checked_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_reconciliation_contract
        ON reconciliation_results (contract_id, id);
    `,
  },
  {
    version: 11,
    description: "per-contract ledger pointers (#720)",
    up: `
      ALTER TABLE monitored_contracts ADD COLUMN last_ledger_sequence INTEGER NOT NULL DEFAULT 0;

      ALTER TABLE monitored_contracts ADD COLUMN start_ledger INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 12,
    description: "webhook delivery outbox with retry state (#611)",
    up: `
      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        subscription_id INTEGER NOT NULL,
        event_id INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        next_attempt_at INTEGER,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(subscription_id, event_id)
      );

      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_retry
        ON webhook_deliveries (status, next_attempt_at);

      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_event
        ON webhook_deliveries (event_id);
    `,
  },
  {
    version: 13,
    description: "dedupe events by RPC event id (#607)",
    up: `
      CREATE TABLE events_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        ledger_sequence INTEGER NOT NULL,
        timestamp INTEGER,
        data_json TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        event_id TEXT,
        UNIQUE(event_id)
      );
      INSERT INTO events_new
        (id, contract_id, event_type, ledger_sequence, timestamp, data_json, created_at, event_id)
        SELECT id, contract_id, event_type, ledger_sequence, timestamp, data_json, created_at,
          ('legacy-' || id)
        FROM events;
      DROP TABLE events;
      ALTER TABLE events_new RENAME TO events;

      CREATE INDEX IF NOT EXISTS idx_events_contract_id
        ON events (contract_id);
      CREATE INDEX IF NOT EXISTS idx_events_ledger_sequence
        ON events (ledger_sequence);
      CREATE INDEX IF NOT EXISTS idx_events_contract_ledger
        ON events (contract_id, ledger_sequence);
      CREATE INDEX IF NOT EXISTS idx_events_contract_type
        ON events (contract_id, event_type);
      CREATE INDEX IF NOT EXISTS idx_events_ledger_event_type
        ON events (ledger_sequence, event_type);
      CREATE INDEX IF NOT EXISTS idx_events_created_at
        ON events (created_at);
      CREATE INDEX IF NOT EXISTS idx_events_contract_type_ledger
        ON events (contract_id, event_type, ledger_sequence);
      CREATE INDEX IF NOT EXISTS idx_events_created_at_ledger
        ON events (created_at, ledger_sequence);
      CREATE INDEX IF NOT EXISTS idx_events_ledger_created_at
        ON events (ledger_sequence, created_at);
      CREATE INDEX IF NOT EXISTS idx_events_event_type
        ON events (event_type);
      CREATE INDEX IF NOT EXISTS idx_events_contract_event_type
        ON events (contract_id, event_type);
    `,
  },
  {
    version: 14,
    description: "create job_drafts table (#667)",
    up: `
      CREATE TABLE IF NOT EXISTS job_drafts (
        id TEXT PRIMARY KEY,
        creator_address TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        expires_at DATETIME
      );

      CREATE INDEX IF NOT EXISTS idx_job_drafts_creator
        ON job_drafts (creator_address);
      CREATE INDEX IF NOT EXISTS idx_job_drafts_expires_at
        ON job_drafts (expires_at);
    `,
  },
  {
    version: 15,
    description: "RPC node failover tables (#531)",
    // Mirrors initializeNodeHealthTables() in failover-recovery.ts.
    up: `
      CREATE TABLE IF NOT EXISTS rpc_node_health (
        node_url TEXT PRIMARY KEY,
        is_healthy INTEGER NOT NULL DEFAULT 1,
        failure_count INTEGER NOT NULL DEFAULT 0,
        last_failure_at INTEGER,
        last_success_at INTEGER,
        next_retry_at INTEGER,
        backoff_duration_ms INTEGER NOT NULL DEFAULT 1000,
        consecutive_successes INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS failover_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        active_node_url TEXT,
        total_failovers INTEGER NOT NULL DEFAULT 0,
        last_failover_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS node_failure_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_url TEXT NOT NULL,
        error_message TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        recovery_attempt_at INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (node_url) REFERENCES rpc_node_health(node_url)
      );

      INSERT OR IGNORE INTO failover_state (id, active_node_url, total_failovers, last_failover_at)
        VALUES (1, NULL, 0, NULL);
    `,
  },
  {
    version: 16,
    description: "store the transaction hash with each indexed event (#700)",
    // The UI needs the transaction hash to link an event to a block explorer.
    // event_id already exists since migration 13 (#607). Rows written before
    // this migration keep a NULL tx_hash.
    up: `
      ALTER TABLE events ADD COLUMN tx_hash TEXT;

      CREATE INDEX IF NOT EXISTS idx_events_tx_hash
        ON events (tx_hash);
    `,
  },
  {
    version: 17,
    description: "webhook subscription failure tracking and auto-disable (#701)",
    // A subscription whose endpoint is permanently dead used to be retried
    // for every matching event, forever. The consecutive failure counter
    // lets the delivery loop disable such a subscription after
    // WEBHOOK_DISABLE_AFTER failures.
    // webhook_subscriptions is created by the bootstrap block in
    // runMigrations(), not by a migration, so it can outlive a replay of the
    // migration list. Add only the columns that are missing.
    up: (database) => {
      const columns = new Set(
        (
          database.prepare("PRAGMA table_info(webhook_subscriptions)").all() as {
            name: string;
          }[]
        ).map((c) => c.name),
      );
      if (!columns.has("consecutive_failures")) {
        database.exec(
          "ALTER TABLE webhook_subscriptions ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0",
        );
      }
      if (!columns.has("disabled_at")) {
        database.exec("ALTER TABLE webhook_subscriptions ADD COLUMN disabled_at DATETIME");
      }
      if (!columns.has("last_error")) {
        database.exec("ALTER TABLE webhook_subscriptions ADD COLUMN last_error TEXT");
      }
      database.exec(`
        CREATE INDEX IF NOT EXISTS idx_webhook_subscriptions_disabled_at
          ON webhook_subscriptions (disabled_at);
      `);
    },
  },
  {
    version: 18,
    description: "create job_participants table and backfill init events (#640)",
    up: `
      CREATE TABLE IF NOT EXISTS job_participants (
        contract_id TEXT NOT NULL,
        address TEXT NOT NULL,
        role TEXT NOT NULL,
        PRIMARY KEY (contract_id, address, role)
      );

      CREATE INDEX IF NOT EXISTS idx_job_participants_address
        ON job_participants (address);

      INSERT OR IGNORE INTO job_participants (contract_id, address, role)
      SELECT contract_id, json_extract(data_json, '$.client'), 'client'
      FROM events
      WHERE json_extract(data_json, '$.client') IS NOT NULL
        AND json_extract(data_json, '$.client') != ''
      UNION
      SELECT contract_id, json_extract(data_json, '$.freelancer'), 'freelancer'
      FROM events
      WHERE json_extract(data_json, '$.freelancer') IS NOT NULL
        AND json_extract(data_json, '$.freelancer') != ''
      UNION
      SELECT contract_id, json_extract(data_json, '$.arbiter'), 'arbiter'
      FROM events
      WHERE json_extract(data_json, '$.arbiter') IS NOT NULL
        AND json_extract(data_json, '$.arbiter') != '';
    `,
  },
  {
    version: 19,
    description: "undecodable_events table for per-event decode failures (#658)",
    up: `
      CREATE TABLE IF NOT EXISTS undecodable_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT,
        ledger_sequence INTEGER,
        contract_id TEXT,
        topic_xdr TEXT,
        value_xdr TEXT,
        error_message TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_undecodable_events_ledger
        ON undecodable_events (ledger_sequence);
    `,
  },
  {
    version: 20,
    description: "composite events index for keyset history paging (#932)",
    up: (database) => {
      const eventsTable = database
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'")
        .get();
      if (eventsTable) {
        database.exec(`
          CREATE INDEX IF NOT EXISTS idx_events_contract_ledger_id
            ON events (contract_id, ledger_sequence, id);
        `);
      }
    },
  },
  {
    version: 21,
    description: "add topics_json column to events (#930)",
    up: "ALTER TABLE events ADD COLUMN topics_json TEXT;",
  },
  {
    version: 22,
    description: "add checked_at index on reconciliation_results for retention cleanup (#925)",
    up: (database) => {
      // reconciliation_results was created in migration 10; guard in case the
      // schema_migrations table was pre-populated without the matching DDL.
      const tableExists = database
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='reconciliation_results'"
        )
        .get();
      if (!tableExists) return;
      database.exec(
        "CREATE INDEX IF NOT EXISTS idx_reconciliation_checked_at ON reconciliation_results (checked_at);"
      );
    },
  },
  {
    version: 23,
    description: "admin_audit_log table for auditing administrative actions (#928)",
    up: `
      CREATE TABLE IF NOT EXISTS admin_audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at DATETIME DEFAULT CURRENT_TIMESTAMP,
        key_index INTEGER NOT NULL,
        request_id TEXT,
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT,
        params_json TEXT,
        status INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_admin_audit_log_at
        ON admin_audit_log (at);
    `,
  },
  {
    version: 24,
    description: "create job_summary table and backfill milestone counts (#889)",
    up: (database) => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS job_summary (
          contract_id TEXT PRIMARY KEY,
          milestone_count INTEGER NOT NULL DEFAULT 0,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
      `);
      backfillJobSummary(database);
    },
  },
  {
    version: 25,
    description: "add filters_json column to webhook_subscriptions (#1041)",
    // Granular per-subscription delivery filters (`milestone_index`, `party`).
    // webhook_subscriptions is created by the bootstrap block in
    // runMigrations(), not by a migration, so guard on the existing columns
    // and add only what is missing.
    up: (database) => {
      const columns = new Set(
        (
          database.prepare("PRAGMA table_info(webhook_subscriptions)").all() as {
            name: string;
          }[]
        ).map((c) => c.name),
      );
      if (!columns.has("filters_json")) {
        database.exec("ALTER TABLE webhook_subscriptions ADD COLUMN filters_json TEXT");
      }
    },
  },
  {
    version: 26,
    description: "create email_subscriptions table (#1044)",
    // Unauthenticated, per-contract email notifications with double opt-in.
    // A row starts unconfirmed; the confirmation token flips `confirmed` and
    // the unsubscribe token deletes the row in one click. `event_types` holds a
    // JSON array of the public notification labels (or ["*"]).
    up: `
      CREATE TABLE IF NOT EXISTS email_subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id TEXT NOT NULL,
        email TEXT NOT NULL,
        event_types TEXT NOT NULL DEFAULT '*',
        confirmed INTEGER NOT NULL DEFAULT 0,
        confirmation_token TEXT NOT NULL UNIQUE,
        unsubscribe_token TEXT NOT NULL UNIQUE,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        confirmed_at DATETIME,
        unsubscribed_at DATETIME,
        UNIQUE(contract_id, email)
      );

      CREATE INDEX IF NOT EXISTS idx_email_subscriptions_contract
        ON email_subscriptions (contract_id);

      CREATE INDEX IF NOT EXISTS idx_email_subscriptions_email
        ON email_subscriptions (email);

      CREATE INDEX IF NOT EXISTS idx_email_subscriptions_confirmed
        ON email_subscriptions (confirmed);
    `,
  },
  {
    version: 27,
    description: "create webhook_signing_secrets table and back-fill a secret per subscription (#1140)",
    // One HMAC secret per subscription for signing event deliveries. It lives
    // in its own table, not as a webhook_subscriptions column, so the many
    // `SELECT * FROM webhook_subscriptions` listings can never return it.
    // Existing subscriptions get a fresh secret here; their owners obtain it
    // through the admin rotate-secret endpoint.
    up: (database) => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS webhook_signing_secrets (
          subscription_id INTEGER PRIMARY KEY,
          secret TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
      `);
      const ids = database
        .prepare(
          `SELECT id FROM webhook_subscriptions
           WHERE id NOT IN (SELECT subscription_id FROM webhook_signing_secrets)`,
        )
        .all() as { id: number }[];
      const insert = database.prepare(
        "INSERT INTO webhook_signing_secrets (subscription_id, secret) VALUES (?, ?)",
      );
      for (const { id } of ids) insert.run(id, generateSigningSecret());
    },
  },
  {
    version: 28,
    description: "create platform_stats table and backfill it from events (#1085)",
    up: (database) => {
      database.exec(PLATFORM_STATS_SCHEMA);
      rebuildPlatformStats(database);
    },
  },
  {
    version: 29,
    description: "persist email deliveries for dedup and retry (#1142, #1143)",
    up: `
      CREATE TABLE IF NOT EXISTS email_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        subscription_id INTEGER NOT NULL,
        event_id INTEGER NOT NULL,
        contract_id TEXT NOT NULL,
        notification_type TEXT NOT NULL,
        milestone_index INTEGER,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        next_attempt_at INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(subscription_id, event_id)
      );

      CREATE INDEX IF NOT EXISTS idx_email_deliveries_retry
        ON email_deliveries (status, next_attempt_at);
    `,
  },
];

/** A new random webhook signing secret: 32 bytes, hex-encoded (#1140). */
function generateSigningSecret(): string {
  return randomBytes(32).toString("hex");
}

/** Index names created by the SQLite schema manager lookup-index migration (#259). */
/**
 * Migration versions this build ships, ascending. Callers compare these
 * against `schema_migrations` to detect a database that is behind the code.
 */
export function getShippedMigrationVersions(): number[] {
  return MIGRATIONS.map((migration) => migration.version).sort((a, b) => a - b);
}

/** Index names created by the version-5 migration (#259), for test assertions. */
// ---------------------------------------------------------------------------
// Exponential backoff retry for schema manager (#258)
// Retries transient SQLite / connection / timeout failures during migrations.
// ---------------------------------------------------------------------------

export interface SchemaRetryConfig {
  /** Maximum number of retry attempts (default: 5) */
  maxRetries: number;
  /** Initial delay in ms after first failure (default: 50) */
  initialBackoffMs: number;
  /** Multiplier applied to backoff on each consecutive failure (default: 2) */
  backoffMultiplier: number;
  /** Ceiling delay in ms (default: 2000) */
  maxBackoffMs: number;
}

const DEFAULT_SCHEMA_RETRY_CONFIG: SchemaRetryConfig = {
  maxRetries: 5,
  initialBackoffMs: 50,
  backoffMultiplier: 2,
  maxBackoffMs: 2000,
};

/** Retryable patterns for SQLite locks and connection/RPC-style timeouts. */
const SCHEMA_RETRYABLE_PATTERNS = [
  "timeout",
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "database is locked",
  "database is busy",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "socket hang up",
  "connect timeout",
  "connection reset",
  "connection refused",
  "connection dropped",
  "RPC connection",
];

export function isSchemaRetryableError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message;
  return SCHEMA_RETRYABLE_PATTERNS.some((p) =>
    msg.toLowerCase().includes(p.toLowerCase()),
  );
}

/**
 * Compute the backoff delay for a given attempt number.
 * attempt 0 → initialBackoffMs
 * attempt 1 → initialBackoffMs * multiplier
 * etc., capped at maxBackoffMs.
 */
export function computeSchemaBackoffMs(
  attempt: number,
  config: Pick<
    SchemaRetryConfig,
    "initialBackoffMs" | "backoffMultiplier" | "maxBackoffMs"
  >,
): number {
  return Math.min(
    config.initialBackoffMs * Math.pow(config.backoffMultiplier, attempt),
    config.maxBackoffMs,
  );
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  const ia = new Int32Array(sab);
  Atomics.wait(ia, 0, 0, ms);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Execute a synchronous schema operation with exponential backoff retry.
 * Used by runMigrations so existing sync callers stay unchanged.
 */
export function withSchemaRetrySync<T>(
  fn: () => T,
  config: Partial<SchemaRetryConfig> = {},
  context: string = "sqlite_schema_manager",
): T {
  const cfg = { ...DEFAULT_SCHEMA_RETRY_CONFIG, ...config };
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= cfg.maxRetries; attempt++) {
    try {
      return fn();
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));

      if (!isSchemaRetryableError(lastError) || attempt >= cfg.maxRetries) {
        throw lastError;
      }

      const delay = computeSchemaBackoffMs(attempt, cfg);
      logger.warn(`${context} failed, retrying`, {
        attempt: attempt + 1,
        maxRetries: cfg.maxRetries,
        backoffMs: delay,
        error: lastError.message,
      });
      sleepSync(delay);
    }
  }

  throw lastError ?? new Error(`${context} failed after retries`);
}

/**
 * Async variant of schema retry for callers that prefer Promise-based backoff
 * (e.g. unit tests asserting increasing delays without blocking the event loop).
 */
export async function withSchemaRetry<T>(
  fn: () => Promise<T> | T,
  config: Partial<SchemaRetryConfig> = {},
  context: string = "sqlite_schema_manager",
): Promise<T> {
  const cfg = { ...DEFAULT_SCHEMA_RETRY_CONFIG, ...config };
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= cfg.maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));

      if (!isSchemaRetryableError(lastError) || attempt >= cfg.maxRetries) {
        throw lastError;
      }

      const delay = computeSchemaBackoffMs(attempt, cfg);
      logger.warn(`${context} failed, retrying`, {
        attempt: attempt + 1,
        maxRetries: cfg.maxRetries,
        backoffMs: delay,
        error: lastError.message,
      });
      await sleep(delay);
    }
  }

  throw lastError ?? new Error(`${context} failed after retries`);
}

/**
 * Ensures the schema_migrations tracking table exists, then applies any
 * pending migrations in version order, each wrapped in its own transaction.
 */
export function runMigrations(
  retryConfig: Partial<SchemaRetryConfig> = {},
): void {
  const monitor = getSqliteSchemaManagerFailureMonitor();
  monitor.checkStall();
  const startedAt = performance.now();
  let failureRecorded = false;

  try {
  const database = getDb();
  lastPreMigrationBackupPath = null;

  // Snapshot the database before any pending migration touches it. This runs
  // outside the migration transaction so the backup holds the committed,
  // pre-migration state.
  const hasMigrationsTable = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
    .get();
  const pendingBeforeRun = MIGRATIONS.filter(
    (migration) =>
      !hasMigrationsTable ||
      !database
        .prepare("SELECT 1 FROM schema_migrations WHERE version = ?")
        .get(migration.version),
  );
  if (pendingBeforeRun.length > 0) {
    createPreMigrationBackup(database, pendingBeforeRun[0].version);
  }

  const runAll = database.transaction(() => {
  // Bootstrap: create the migrations tracking table if it doesn't exist yet
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      description TEXT NOT NULL,
      applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS webhook_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contract_id TEXT NOT NULL,
      webhook_url TEXT NOT NULL,
      event_types TEXT NOT NULL DEFAULT '*',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(contract_id, webhook_url)
    );

    CREATE TABLE IF NOT EXISTS job_summary (
      contract_id TEXT PRIMARY KEY,
      milestone_count INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  for (const migration of MIGRATIONS) {
    const applied = database
      .prepare("SELECT version FROM schema_migrations WHERE version = ?")
      .get(migration.version);

    if (applied) continue;

    logger.info("Applying DB migration", {
      version: migration.version,
      description: migration.description,
    });

    // Run migration inside a transaction – rolls back fully on any error
    const applyMigration = database.transaction(() => {
      if (typeof migration.up === "function") {
        migration.up(database);
      } else {
        database.exec(migration.up);
      }
      database
        .prepare(
          "INSERT INTO schema_migrations (version, description) VALUES (?, ?)"
        )
        .run(migration.version, migration.description);
    });

    try {
      // Transient SQLite failures (locked/busy database) are retried with
      // backoff; the savepoint means a failed attempt leaves nothing behind.
      withSchemaRetrySync(
        applyMigration,
        retryConfig,
        `migration_${migration.version}`,
      );
      logger.info("Migration applied", { version: migration.version });
    } catch (err) {
      logger.error("Migration failed – rolled back", {
        version: migration.version,
        error: err instanceof Error ? err.message : String(err),
      });
      monitor.recordFailure("migration", {
        error: err instanceof Error ? err.message : String(err),
        version: migration.version,
        description: migration.description,
        elapsedMs: Math.round(performance.now() - startedAt),
      });
      failureRecorded = true;
      throw err;
    }
  }
  });

    runAll();
    monitor.recordSuccess();
  } catch (err) {
    // A bootstrap failure never reached the per-migration handler above.
    if (!failureRecorded) {
      monitor.recordFailure("bootstrap", {
        error: err instanceof Error ? err.message : String(err),
        elapsedMs: Math.round(performance.now() - startedAt),
      });
    }
    throw err;
  }
}

/**
 * @deprecated Use runMigrations() instead.
 * Kept for backward-compatibility so existing test setup still works.
 */
export function initSchema() {
  runMigrations();
}

/**
 * Verifies every migration in MIGRATIONS is recorded as applied in
 * schema_migrations. Throws if the table is missing or a version hasn't
 * been applied yet, so callers can fail fast on a stale/out-of-sync
 * database instead of hitting confusing SQL errors later (#282).
 */
export function verifySchemaUpToDate(): void {
  const database = getDb();

  const migrationsTable = database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'"
    )
    .get();

  if (!migrationsTable) {
    throw new Error(
      "Database schema is out of sync: schema_migrations table not found. Run runMigrations() first."
    );
  }

  const appliedVersions = new Set(
    (
      database.prepare("SELECT version FROM schema_migrations").all() as Array<{
        version: number;
      }>
    ).map((row) => row.version)
  );

  const missing = MIGRATIONS.filter((m) => !appliedVersions.has(m.version));
  if (missing.length > 0) {
    throw new Error(
      `Database schema is out of sync: missing migrations ${missing
        .map((m) => `${m.version} (${m.description})`)
        .join(", ")}. Run runMigrations() first.`
    );
  }
}

// ---------------------------------------------------------------------------
// Schema verification hooks (#264)
// ---------------------------------------------------------------------------

/**
 * Index names created by the schema manager migrations. Exported so modules
 * and tests can assert the exact lookup indexes the schema manager relies on
 * without hardcoding names (#259).
 */
export const SCHEMA_MANAGER_INDEXES = [
  "idx_events_contract_id",
  "idx_events_ledger_sequence",
  "idx_events_contract_ledger",
  "idx_events_contract_type",
  "idx_webhook_subscriptions_contract",
  "idx_events_ledger_event_type",
  "idx_monitored_contracts_active",
  "idx_events_created_at",
  "idx_events_contract_type_ledger",
] as const;

export interface SchemaVerificationResult {
  valid: boolean;
  missingTables: string[];
  missingColumns: Record<string, string[]>;
  migrationVersionGap: boolean;
  errors: string[];
}

const EXPECTED_TABLES: Record<string, string[]> = {
  events: [
    "id",
    "contract_id",
    "event_type",
    "ledger_sequence",
    "timestamp",
    "data_json",
    "created_at",
    "event_id",
    "topics_json",
  ],
  indexer_state: ["key", "value"],
  monitored_contracts: [
    "id",
    "contract_id",
    "label",
    "active",
    "registered_at",
    "last_ledger_sequence",
    "start_ledger",
  ],
  schema_migrations: ["version", "description", "applied_at"],
};

/**
 * Verify the database schema structure matches expected state.
 * Returns a detailed result indicating any discrepancies.
 */
export function verifySchemaIntegrity(): SchemaVerificationResult {
  const database = getDb();
  const missingTables: string[] = [];
  const missingColumns: Record<string, string[]> = {};
  const errors: string[] = [];
  let migrationVersionGap = false;

  // Check required tables exist
  for (const tableName of Object.keys(EXPECTED_TABLES)) {
    const table = database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=?"
      )
      .get(tableName);

    if (!table) {
      missingTables.push(tableName);
      continue;
    }

    // Check required columns
    const columns = database
      .prepare(`PRAGMA table_info(${tableName})`)
      .all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((c) => c.name));

    const missing = EXPECTED_TABLES[tableName].filter(
      (col) => !columnNames.has(col)
    );
    if (missing.length > 0) {
      missingColumns[tableName] = missing;
    }
  }

  // Check migration version continuity
  try {
    const applied = database
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all() as Array<{ version: number }>;
    const versions = applied.map((r) => r.version);
    for (let i = 1; i < versions.length; i++) {
      if (versions[i] - versions[i - 1] > 1) {
        migrationVersionGap = true;
        errors.push(
          `Migration version gap between ${versions[i - 1]} and ${versions[i]}`
        );
      }
    }
  } catch {
    errors.push("schema_migrations table is unreadable");
  }

  const valid =
    missingTables.length === 0 &&
    Object.keys(missingColumns).length === 0 &&
    !migrationVersionGap;

  return {
    valid,
    missingTables,
    missingColumns,
    migrationVersionGap,
    errors,
  };
}

/**
 * Verify schema integrity and throw if the database is out of sync.
 * Call this before starting the poller to prevent data corruption.
 */
export function assertSchemaValid(): void {
  const result = verifySchemaIntegrity();
  if (!result.valid) {
    const reasons = [
      ...result.missingTables.map((t) => `missing table: ${t}`),
      ...Object.entries(result.missingColumns).map(
        ([t, cols]) => `missing columns in ${t}: ${cols.join(", ")}`
      ),
      ...result.errors,
    ];
    throw new Error(
      `Schema verification failed – database out of sync: ${reasons.join("; ")}`
    );
  }
}

// ---------------------------------------------------------------------------
// Dynamic poller throttle parameters (#265)
// ---------------------------------------------------------------------------

export interface PollerThrottleState {
  currentIntervalMs: number;
  lastProcessedEventCount: number;
  idleCycles: number;
  lastLoadAdjustmentAt: number;
}

const BASE_POLL_INTERVAL_MS = parseInt(
  process.env.POLL_INTERVAL_MS || "15000",
  10,
);
const MIN_POLL_INTERVAL_MS = parseInt(
  process.env.POLLER_MIN_INTERVAL_MS || "5000",
  10,
);
const MAX_POLL_INTERVAL_MS = parseInt(
  process.env.POLLER_MAX_INTERVAL_MS || "60000",
  10,
);
const IDLE_MULTIPLIER = parseInt(
  process.env.POLLER_IDLE_MULTIPLIER || "2",
  10,
);
const IDLE_THRESHOLD_CYCLES = parseInt(
  process.env.POLLER_IDLE_THRESHOLD || "3",
  10,
);
const LOAD_DECREASE_FACTOR = parseFloat(
  process.env.POLLER_LOAD_DECREASE_FACTOR || "0.5",
);

let pollerThrottleState: PollerThrottleState = {
  currentIntervalMs: BASE_POLL_INTERVAL_MS,
  lastProcessedEventCount: 0,
  idleCycles: 0,
  lastLoadAdjustmentAt: Date.now(),
};

/**
 * Get the current poller throttle state (read-only snapshot).
 */
export function getPollerThrottleState(): PollerThrottleState {
  return { ...pollerThrottleState };
}

/**
 * Reset poller throttle state to defaults (useful for tests).
 */
export function resetPollerThrottleState(): void {
  pollerThrottleState = {
    currentIntervalMs: BASE_POLL_INTERVAL_MS,
    lastProcessedEventCount: 0,
    idleCycles: 0,
    lastLoadAdjustmentAt: Date.now(),
  };
}

/**
 * Adjust poller interval based on processing load.
 * Called after each poll cycle with the number of events processed.
 * When idle (no events), the interval increases up to MAX_POLL_INTERVAL_MS.
 * When under load (events processed), the interval decreases toward MIN_POLL_INTERVAL_MS.
 */
export function adjustPollerInterval(
  processedEventCount: number,
): PollerThrottleState {
  const state = pollerThrottleState;
  state.lastProcessedEventCount = processedEventCount;

  if (processedEventCount === 0) {
    state.idleCycles += 1;
    if (state.idleCycles >= IDLE_THRESHOLD_CYCLES) {
      state.currentIntervalMs = Math.min(
        state.currentIntervalMs * IDLE_MULTIPLIER,
        MAX_POLL_INTERVAL_MS,
      );
    }
  } else {
    state.idleCycles = 0;
    state.currentIntervalMs = Math.max(
      MIN_POLL_INTERVAL_MS,
      Math.floor(state.currentIntervalMs * LOAD_DECREASE_FACTOR),
    );
  }

  state.lastLoadAdjustmentAt = Date.now();
  return { ...state };
}

/**
 * Get the current effective poll interval in milliseconds.
 */
export function getCurrentPollIntervalMs(): number {
  return pollerThrottleState.currentIntervalMs;
}

// ---------------------------------------------------------------------------
// Indexer state
// ---------------------------------------------------------------------------

export function getLastIndexedLedger(): number {
  const db = getDb();
  const row = db
    .prepare("SELECT value FROM indexer_state WHERE key = 'last_ledger_sequence'")
    .get();
  return row ? parseInt((row as { value: string }).value, 10) : 0;
}

/**
 * Atomically update the last indexed ledger inside a transaction.
 * This ensures data consistency when multiple operations need to coordinate
 * on the ledger pointer update.
 */
export function setLastIndexedLedger(seq: number) {
  const db = getDb();
  const updateTransaction = db.transaction(() => {
    const stmt = db.prepare(
      "UPDATE indexer_state SET value = ? WHERE key = 'last_ledger_sequence'"
    );
    stmt.run(seq.toString());
  });
  updateTransaction();
}

export interface SkippedLedgerRange {
  from: number;
  to: number;
  clampedTo: number;
  recordedAt: string;
}

/**
 * Record a ledger window skipped because the RPC no longer retains it (#609).
 * Stored in indexer_state so an operator can backfill from an archive RPC.
 */
export function recordSkippedLedgerRange(from: number, to: number): SkippedLedgerRange {
  const clampedTo = to + 1;
  const entry: SkippedLedgerRange = {
    from,
    to,
    clampedTo,
    recordedAt: new Date().toISOString(),
  };
  const db = getDb();
  db.prepare(
    `INSERT INTO indexer_state (key, value) VALUES ('skipped_ledger_range', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(JSON.stringify(entry));
  return entry;
}

/** Last retention-gap window recorded by the poller, if any (#609). */
export function getSkippedLedgerRange(): SkippedLedgerRange | null {
  try {
    const db = getDb();
    const row = db
      .prepare("SELECT value FROM indexer_state WHERE key = 'skipped_ledger_range'")
      .get() as { value: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.value) as SkippedLedgerRange;
  } catch {
    return null;
  }
}

/** Read an arbitrary `indexer_state` value, or `undefined` if the key is unset. */
export function getIndexerStateValue(key: string): string | undefined {
  const row = getDb()
    .prepare("SELECT value FROM indexer_state WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value;
}

/** Insert or overwrite an arbitrary `indexer_state` value. */
export function setIndexerStateValue(key: string, value: string): void {
  getDb()
    .prepare(
      `INSERT INTO indexer_state (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    )
    .run(key, value);
}

// ---------------------------------------------------------------------------
// Monitored contracts (#85)
// ---------------------------------------------------------------------------

/**
 * Registers a contract for polling, or re-activates it if it was previously
 * deregistered. Idempotent - calling this repeatedly for the same
 * contract_id never creates duplicate rows.
 * Wrapped in a transaction so concurrent writes never leave partial state.
 *
 * When `startLedger` is provided and the contract is newly registered, it
 * becomes the contract's `start_ledger` – the ledger from which the contract's
 * own polling pointer begins. On re-activation of an existing contract, the
 * existing `start_ledger` is preserved.
 */
export function registerContract(
  contractId: string,
  label?: string,
  startLedger?: number,
): void {
  const db = getDb();
  const tx = db.transaction(() => {
    const existing = db
      .prepare("SELECT start_ledger FROM monitored_contracts WHERE contract_id = ?")
      .get(contractId) as { start_ledger: number } | undefined;

    const start = startLedger !== undefined && !existing ? startLedger : 0;

    db.prepare(
      `INSERT INTO monitored_contracts (contract_id, label, active, start_ledger)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(contract_id) DO UPDATE SET
         active = 1,
         label = COALESCE(excluded.label, monitored_contracts.label)`,
    ).run(contractId, label ?? null, start);
  });
  tx();
}

/**
 * Marks a contract inactive so it's excluded from getActiveContractIds()
 * without deleting its historical event data.
 * Wrapped in a transaction so concurrent writes never leave partial state.
 */
export function deregisterContract(contractId: string): void {
  const db = getDb();
  const tx = db.transaction(() => {
    db.prepare(
      "UPDATE monitored_contracts SET active = 0 WHERE contract_id = ?"
    ).run(contractId);
  });
  tx();
}

export interface MonitoredContractRecord {
  id: number;
  contract_id: string;
  label: string | null;
  active: number;
  registered_at: string;
  last_ledger_sequence: number;
  start_ledger: number;
}

/**
 * Returns all monitored contracts with active status and registration time.
 */
export function getAllContracts(): MonitoredContractRecord[] {
  const db = getDb();
  return db
    .prepare("SELECT * FROM monitored_contracts ORDER BY id ASC")
    .all() as MonitoredContractRecord[];
}

/**
 * Returns the contract_ids currently marked active for polling.
 */
export function getActiveContractIds(): string[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT contract_id FROM monitored_contracts WHERE active = 1")
    .all() as Array<{ contract_id: string }>;
  return rows.map((row) => row.contract_id);
}

export interface ActiveContractPointer {
  contractId: string;
  lastLedgerSequence: number;
  startLedger: number;
}

/**
 * Returns active contracts with the ledger each one has been indexed up to.
 *
 * A contract that has never been polled (`last_ledger_sequence` = 0) starts
 * just before its `start_ledger`, so a contract registered with an explicit
 * start ledger is backfilled from there instead of from the global pointer
 * (#720). With no start ledger either, it falls back to the global
 * `indexer_state.last_ledger_sequence`, which keeps legacy single-contract
 * setups unchanged.
 */
export function getActiveContractsWithPointers(): ActiveContractPointer[] {
  const db = getDb();
  const globalLedger = getLastIndexedLedger();
  const rows = db
    .prepare(
      `SELECT contract_id,
              CASE
                WHEN last_ledger_sequence > 0 THEN last_ledger_sequence
                WHEN start_ledger > 0 THEN start_ledger - 1
                ELSE ?
              END AS last_ledger_sequence,
              start_ledger
       FROM monitored_contracts
       WHERE active = 1
       ORDER BY id`,
    )
    .all(globalLedger) as Array<{
    contract_id: string;
    last_ledger_sequence: number;
    start_ledger: number;
  }>;
  return rows.map((row) => ({
    contractId: row.contract_id,
    lastLedgerSequence: row.last_ledger_sequence,
    startLedger: row.start_ledger,
  }));
}

/**
 * Atomically advance a single contract's ledger pointer. Wrapped in a
 * transaction so concurrent updates never leave partial state.
 */
export function updateContractPointer(
  contractId: string,
  newLedger: number,
): void {
  const db = getDb();
  const tx = db.transaction(() => {
    db.prepare(
      "UPDATE monitored_contracts SET last_ledger_sequence = ? WHERE contract_id = ?",
    ).run(newLedger, contractId);
  });
  tx();
}

// ---------------------------------------------------------------------------
// Event insertion with atomic transactions (#84)
// ---------------------------------------------------------------------------

/**
 * Checks whether an event with the given (contract_id, ledger_sequence,
 * event_type) already exists. Since migration v12 the write path dedupes on
 * UNIQUE(event_id), so this triple lookup is only a compatibility helper;
 * prefer isDuplicateEventId() for the actual dedupe check.
 */
export function isDuplicateEvent(
  contractId: string,
  ledgerSequence: number,
  eventType: string
): boolean {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT 1 FROM events
       WHERE contract_id = ? AND ledger_sequence = ? AND event_type = ?
       LIMIT 1`
    )
    .get(contractId, ledgerSequence, eventType);
  return row !== undefined;
}

/**
 * Stable dedupe key for an event row: the RPC event id when known,
 * otherwise the legacy (contract, ledger, type) triple (#607).
 */
export function eventDedupeId(ev: Pick<EventRow, "contractId" | "ledgerSequence" | "eventType"> & { eventId?: string | null }): string {
  if (ev.eventId) return ev.eventId;
  return `${ev.contractId}:${ev.ledgerSequence}:${ev.eventType}`;
}

/** True when an event with this RPC event id is already stored (#607). */
export function isDuplicateEventId(eventId: string): boolean {
  const db = getDb();
  const row = db
    .prepare(`SELECT 1 FROM events WHERE event_id = ? LIMIT 1`)
    .get(eventId);
  return row !== undefined;
}

/**
 * Insert a single event row.  For atomic batch inserts use insertEventBatch().
 * Wrapped in a transaction so concurrent writes never leave partial state.
 */
export function insertEvent(
  contractId: string,
  eventType: string,
  ledgerSequence: number,
  timestamp: number | null,
  dataJson: string,
  eventId?: string | null,
  txHash: string | null = null
): boolean {
  const db = getDb();
  const tx = db.transaction(() => {
    const stmt = db.prepare(`
      INSERT OR IGNORE INTO events
      (contract_id, event_type, ledger_sequence, timestamp, data_json, event_id, tx_hash, topics_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      contractId,
      eventType,
      ledgerSequence,
      timestamp,
      dataJson,
      eventId ?? `${contractId}:${ledgerSequence}:${eventType}`,
      txHash,
      null
    );
    if (result.changes > 0) {
      recordJobParticipants(db, contractId, eventType, dataJson);
      updateJobSummaryOnEvent(db, contractId, eventType, dataJson);
      if (affectsPlatformStats(eventType)) refreshPlatformStats(db, [contractId]);
    }
    return result.changes > 0;
  });
  const inserted = tx();
  if (inserted) {
    const affected = extractAddressesFromEvents([
      { contractId, eventType, ledgerSequence, timestamp, dataJson },
    ]);
    if (affected.length > 0) {
      invalidateJobsByWalletCache(affected);
    } else {
      const participants = db
        .prepare("SELECT address FROM job_participants WHERE contract_id = ?")
        .all(contractId) as Array<{ address: string }>;
      if (participants.length > 0) {
        invalidateJobsByWalletCache(participants.map((p) => p.address));
      }
    }
    invalidateJobState(contractId);
  }
  return inserted;
}

export interface EventRow {
  contractId: string;
  eventType: string;
  ledgerSequence: number;
  /** Ledger close time (epoch secs), or null when the RPC gave none. */
  timestamp: number | null;
  dataJson: string;
  /** Stable RPC event id (event.id); dedupe key via UNIQUE(event_id) (#607). */
  eventId?: string;
  /**
   * Hash of the transaction that emitted the event (#700). `null` for rows
   * indexed before the column existed.
   */
  txHash?: string | null;
  /**
   * JSON array of decoded extra topics (topic[1..]) (#930). `null` for rows
   * indexed before migration 20 — historical topics were never stored and
   * cannot be recovered from the database.
   */
  topicsJson?: string | null;
}

interface CachedJobSnapshot {
  milestones?: Array<unknown> | number;
  milestoneCount?: number;
  milestone_count?: number;
  client?: string;
  freelancer?: string;
  arbiter?: string;
}

/**
 * Extracts wallet participants from an event if it is an init/initialized event,
 * and inserts them into the job_participants table.
 */
export function recordJobParticipants(
  db: import("better-sqlite3").Database,
  contractId: string,
  eventType: string,
  dataJson: string,
): void {
  // escrow-factory's `created` event names the parties too, but the job is the
  // new escrow, whose own init event records them under the escrow's id; the
  // factory itself is not anyone's job.
  if (eventType.toLowerCase() === "created") return;
  try {
    const data = JSON.parse(dataJson) as Record<string, unknown>;
    const insertStmt = db.prepare(
      `INSERT OR IGNORE INTO job_participants (contract_id, address, role)
       VALUES (?, ?, ?)`
    );

    if (typeof data.client === "string" && data.client.trim().length > 0) {
      insertStmt.run(contractId, data.client.trim(), "client");
    }
    if (typeof data.freelancer === "string" && data.freelancer.trim().length > 0) {
      insertStmt.run(contractId, data.freelancer.trim(), "freelancer");
    }
    if (typeof data.arbiter === "string" && data.arbiter.trim().length > 0) {
      insertStmt.run(contractId, data.arbiter.trim(), "arbiter");
    }
  } catch {
    // Unparseable dataJson - ignore participant extraction
  }
}

/**
 * Updates or sets the stored milestone count in the job_summary table for a contract.
 */
export function setJobSummaryMilestoneCount(
  contractId: string,
  count: number,
  db?: Database.Database,
): void {
  const database = db ?? getDb();
  const safeCount = Math.max(0, Math.floor(count));
  database
    .prepare(
      `INSERT INTO job_summary (contract_id, milestone_count, updated_at)
       VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(contract_id) DO UPDATE SET
         milestone_count = excluded.milestone_count,
         updated_at = excluded.updated_at`
    )
    .run(contractId, safeCount);
}

/**
 * Reads summary info (milestone_count) for a contract from job_summary.
 */
export function getJobSummary(
  contractId: string,
  db?: Database.Database,
): { contract_id: string; milestone_count: number } | null {
  const database = db ?? getDb();
  const row = database
    .prepare("SELECT contract_id, milestone_count FROM job_summary WHERE contract_id = ?")
    .get(contractId) as { contract_id: string; milestone_count: number } | undefined;
  return row ?? null;
}

/**
 * Rebuilds the milestone_count in job_summary for a contract deterministically
 * from ordered indexed events, falling back to jobStateCache snapshots when
 * initial events fell out of retention.
 */
export function rebuildJobSummaryForContract(
  db: Database.Database,
  contractId: string,
): number {
  const hasEventsTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'")
    .get();
  if (!hasEventsTable) return 0;

  const rows = db
    .prepare(
      `SELECT event_type, data_json, ledger_sequence, id
       FROM events
       WHERE contract_id = ?
       ORDER BY ledger_sequence ASC, id ASC`
    )
    .all(contractId) as Array<{
      event_type: string;
      data_json: string;
      ledger_sequence: number;
      id: number;
    }>;

  const cached = jobStateCache.get<CachedJobSnapshot>(contractId);
  let snapshotCount: number | null = null;
  if (cached) {
    if (Array.isArray(cached.milestones)) {
      snapshotCount = cached.milestones.length;
    } else if (typeof cached.milestoneCount === "number" && Number.isFinite(cached.milestoneCount)) {
      snapshotCount = Math.max(0, Math.floor(cached.milestoneCount));
    } else if (typeof cached.milestone_count === "number" && Number.isFinite(cached.milestone_count)) {
      snapshotCount = Math.max(0, Math.floor(cached.milestone_count));
    }
  }

  const existingSummary = db
    .prepare("SELECT milestone_count FROM job_summary WHERE contract_id = ?")
    .get(contractId) as { milestone_count: number } | undefined;

  let count = 0;
  const hasInitInRows = rows.some((r) => {
    const t = (r.event_type || "").toLowerCase();
    return t === "init" || t === "initialized";
  });

  if (!hasInitInRows) {
    if (snapshotCount !== null && snapshotCount > 0) {
      count = snapshotCount;
    } else if (existingSummary && existingSummary.milestone_count > 0) {
      count = existingSummary.milestone_count;
    }
  }

  for (const row of rows) {
    const type = (row.event_type || "").toLowerCase();
    let data: Record<string, unknown> | null = null;
    try {
      data = JSON.parse(row.data_json) as Record<string, unknown>;
    } catch {
      data = null;
    }

    if (type === "init" || type === "initialized") {
      if (data) {
        const direct = data["milestone_count"];
        if (typeof direct === "number" && Number.isFinite(direct)) {
          count = Math.max(0, Math.floor(direct));
        } else if (typeof direct === "string" && /^\d+$/.test(direct.trim())) {
          count = parseInt(direct.trim(), 10);
        } else if (Array.isArray(data["milestones"])) {
          count = (data["milestones"] as unknown[]).length;
        } else {
          count = 0;
        }
      } else {
        count = 0;
      }
    } else if (
      type === "add_milestone" ||
      type === "ms_add" ||
      type === "milestone_add" ||
      type === "milestone_added"
    ) {
      if (data && typeof data["milestone_count"] === "number" && Number.isFinite(data["milestone_count"])) {
        count = Math.max(0, Math.floor(data["milestone_count"]));
      } else if (data && typeof data["delta"] === "number" && Number.isFinite(data["delta"])) {
        count = Math.max(0, count + Math.floor(data["delta"]));
      } else if (data && Array.isArray(data["milestones"])) {
        count = Math.max(0, count + (data["milestones"] as unknown[]).length);
      } else {
        count = Math.max(0, count + 1);
      }
    } else if (
      type === "reduce_milestone" ||
      type === "ms_reduce" ||
      type === "milestone_reduce" ||
      type === "milestone_reduced"
    ) {
      if (data && typeof data["milestone_count"] === "number" && Number.isFinite(data["milestone_count"])) {
        count = Math.max(0, Math.floor(data["milestone_count"]));
      } else if (data && typeof data["delta"] === "number" && Number.isFinite(data["delta"])) {
        count = Math.max(0, count - Math.floor(data["delta"]));
      } else {
        count = Math.max(0, count - 1);
      }
    }
  }

  // Bounds safety: guard against negative counts
  count = Math.max(0, count);

  db.prepare(`
    INSERT INTO job_summary (contract_id, milestone_count, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(contract_id) DO UPDATE SET
      milestone_count = excluded.milestone_count,
      updated_at = excluded.updated_at
  `).run(contractId, count);

  return count;
}

/**
 * Updates job_summary when a new event row is inserted.
 */
export function updateJobSummaryOnEvent(
  db: Database.Database,
  contractId: string,
  eventType: string,
  _dataJson: string,
): void {
  const type = (eventType || "").toLowerCase();
  if (type === "created") return;

  const isInit = type === "init" || type === "initialized";
  const isAdd =
    type === "add_milestone" ||
    type === "ms_add" ||
    type === "milestone_add" ||
    type === "milestone_added";
  const isReduce =
    type === "reduce_milestone" ||
    type === "ms_reduce" ||
    type === "milestone_reduce" ||
    type === "milestone_reduced";

  if (!isInit && !isAdd && !isReduce) {
    const existing = db
      .prepare("SELECT milestone_count FROM job_summary WHERE contract_id = ?")
      .get(contractId) as { milestone_count: number } | undefined;
    if (!existing) {
      const cached = jobStateCache.get<CachedJobSnapshot>(contractId);
      if (cached) {
        const count = Array.isArray(cached.milestones)
          ? cached.milestones.length
          : typeof cached.milestoneCount === "number"
          ? cached.milestoneCount
          : typeof cached.milestone_count === "number"
          ? cached.milestone_count
          : 0;
        if (count > 0) {
          setJobSummaryMilestoneCount(contractId, count, db);
        }
      }
    }
    return;
  }

  rebuildJobSummaryForContract(db, contractId);
}

/**
 * Backfills job_summary for all existing indexed contracts from events.
 */
export function backfillJobSummary(database?: Database.Database): void {
  const db = database ?? getDb();
  const tables = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all() as Array<{ name: string }>
    ).map((t) => t.name)
  );
  const sources: string[] = [];
  if (tables.has("events")) sources.push("SELECT DISTINCT contract_id FROM events");
  if (tables.has("job_participants"))
    sources.push("SELECT DISTINCT contract_id FROM job_participants");
  if (sources.length === 0) return;

  const contractRows = db
    .prepare(sources.join(" UNION "))
    .all() as Array<{ contract_id: string }>;

  for (const { contract_id } of contractRows) {
    rebuildJobSummaryForContract(db, contract_id);
  }
}

/**
 * Emit a sqlite_schema_manager poll diagnostics debug log. Always includes
 * elapsedMs so log-based validation can assert timing fields are present (#261).
 */
export function logSchemaManagerPollDiagnostics(
  operation: string,
  startedAtMs: number,
  payloadSizeBytes: number,
): void {
  const elapsedMs = Date.now() - startedAtMs;
  logger.debug(
    `sqlite_schema_manager poll diagnostics operation=${operation} elapsedMs=${elapsedMs} payloadSizeBytes=${payloadSizeBytes}`,
    { operation, elapsedMs, payloadSizeBytes },
  );
}

/**
 * Atomically insert a batch of events AND advance the ledger pointer.
 * If any insertion fails the entire batch and the ledger update are rolled back,
 * so the indexer pointer never advances past un-committed data (#84).
 */
export function insertEventBatch(events: EventRow[], newLedger: number): void {
  const db = getDb();
  const startedAt = Date.now();

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO events
    (contract_id, event_type, ledger_sequence, timestamp, data_json, event_id, tx_hash, topics_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const updateLedger = db.prepare(
    "UPDATE indexer_state SET value = ? WHERE key = 'last_ledger_sequence'"
  );

  const batchTransaction = db.transaction(() => {
    const statsContracts = new Set<string>();
    for (const ev of events) {
      const res = insertStmt.run(
        ev.contractId,
        ev.eventType,
        ev.ledgerSequence,
        ev.timestamp,
        ev.dataJson,
        eventDedupeId(ev),
        ev.txHash ?? null,
        ev.topicsJson ?? null
      );
      if (res.changes > 0) {
        recordJobParticipants(db, ev.contractId, ev.eventType, ev.dataJson);
        updateJobSummaryOnEvent(db, ev.contractId, ev.eventType, ev.dataJson);
        if (affectsPlatformStats(ev.eventType)) statsContracts.add(ev.contractId);
      }
    }
    refreshPlatformStats(db, statsContracts);
    updateLedger.run(newLedger.toString());
  });

  batchTransaction();

  const affectedAddresses = extractAddressesFromEvents(events);
  if (affectedAddresses.length > 0) {
    invalidateJobsByWalletCache(affectedAddresses);
  } else {
    const contractIds = Array.from(new Set(events.map((e) => e.contractId)));
    if (contractIds.length > 0) {
      const placeholders = contractIds.map(() => "?").join(",");
      const participants = db
        .prepare(`SELECT DISTINCT address FROM job_participants WHERE contract_id IN (${placeholders})`)
        .all(...contractIds) as Array<{ address: string }>;
      if (participants.length > 0) {
        invalidateJobsByWalletCache(participants.map((p) => p.address));
      }
    }
  }

  for (const ev of events) {
    invalidateJobState(ev.contractId);
  }

  const payloadSizeBytes = events.reduce(
    (sum, ev) => sum + Buffer.byteLength(ev.dataJson, "utf8"),
    0,
  );
  logSchemaManagerPollDiagnostics("insertEventBatch", startedAt, payloadSizeBytes);
}

/**
 * Insert a batch of events WITHOUT touching the live indexer_state ledger
 * pointer. Used for custom historical event imports (event_type_filter's
 * dynamic start/end ledger support) so a backfill over an arbitrary past
 * range can never advance or rewind last_ledger_sequence - only the live
 * poller (insertEventBatch, driven strictly by lastLedger+1..currentLedger)
 * is allowed to move that pointer. Rows still go through INSERT OR IGNORE
 * against the same UNIQUE(contract_id, ledger_sequence, event_type)
 * constraint, so re-running a historical import is idempotent exactly like
 * the live poller.
 *
 * Returns the number of rows actually inserted (excludes rows ignored as
 * duplicates).
 *
 * Superseded by the range-validating overload defined later in this file,
 * which every caller uses.
 */

// ---------------------------------------------------------------------------
// In-memory event queue locks for concurrent inserts (#260)
// ---------------------------------------------------------------------------
// Concurrent RPC notifications routinely carry the same event more than once
// (retried pages, overlapping poll windows, several producers in one
// process). insertEvent / insertEventBatch already rely on INSERT OR IGNORE +
// the UNIQUE constraint to keep the events table itself duplicate-free, but
// two async callers racing on the same event identity still both perform the
// (redundant) insert work concurrently. These locked wrappers serialize per
// event identity – keyed on contract_id|ledger_sequence|event_type – so
// exactly one caller does the work for a given event; unrelated events still
// persist concurrently.

const eventInsertLockTails = new Map<string, Promise<void>>();

/** Optional hook used by tests to observe/gate lock acquisition (#260). */
let eventInsertLockHookForTests: ((key: string) => Promise<void>) | null = null;

function eventInsertLockKey(
  contractId: string,
  ledgerSequence: number,
  eventType: string
): string {
  return `${contractId}:${ledgerSequence}:${eventType}`;
}

/** Test helper – drop all in-memory insert locks between cases. */
export function resetEventInsertLocksForTests(): void {
  eventInsertLockTails.clear();
  eventInsertLockHookForTests = null;
}

/** Test helper – observe or gate lock acquisition in concurrency tests. */
export function setEventInsertLockHookForTests(
  hook: ((key: string) => Promise<void>) | null
): void {
  eventInsertLockHookForTests = hook;
}

/** Event identities currently locked/queued – exposed for concurrency assertions. */
export function getEventInsertLockCount(): number {
  return eventInsertLockTails.size;
}

async function withEventInsertLock<T>(
  key: string,
  fn: () => T | Promise<T>
): Promise<T> {
  const previous = eventInsertLockTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate, () => gate);
  eventInsertLockTails.set(key, tail);

  try {
    await previous.catch(() => undefined);
    if (eventInsertLockHookForTests) {
      await eventInsertLockHookForTests(key);
    }
    return await fn();
  } finally {
    release();
    if (eventInsertLockTails.get(key) === tail) {
      eventInsertLockTails.delete(key);
    }
  }
}

async function acquireEventLocksInOrder(
  keys: string[],
  fn: () => void
): Promise<void> {
  if (keys.length === 0) {
    fn();
    return;
  }
  const [head, ...tail] = keys;
  await withEventInsertLock(head, () => acquireEventLocksInOrder(tail, fn));
}

/**
 * Lock-protected variant of insertEvent for concurrent async notification
 * producers (#260). Serializes calls that share the same (contract_id,
 * ledger_sequence, event_type) identity, so overlapping notifications for the
 * same event cannot race each other into duplicate work.
 */
export async function insertEventLocked(
  contractId: string,
  eventType: string,
  ledgerSequence: number,
  timestamp: number,
  dataJson: string
): Promise<boolean> {
  const key = eventInsertLockKey(contractId, ledgerSequence, eventType);
  return withEventInsertLock(key, () =>
    insertEvent(contractId, eventType, ledgerSequence, timestamp, dataJson)
  );
}

/**
 * Lock-protected variant of insertEventBatch (#260). Acquires the lock for
 * every distinct event identity in the batch, in sorted order, before running
 * the batch transaction – so a concurrent insertEventLocked /
 * insertEventBatchLocked call sharing an identity waits its turn.
 */
export async function insertEventBatchLocked(
  events: EventRow[],
  newLedger: number
): Promise<void> {
  const keys = [
    ...new Set(
      events.map((ev) =>
        ev.eventId
          ? `id:${ev.eventId}`
          : eventInsertLockKey(ev.contractId, ev.ledgerSequence, ev.eventType)
      )
    ),
  ].sort();

  await acquireEventLocksInOrder(keys, () => {
    insertEventBatch(events, newLedger);
  });
}

/**
 * Insert a batch of events WITHOUT touching the live indexer_state ledger
 * pointer. Used for custom historical event imports (event_type_filter's
 * dynamic start/end ledger support) so a backfill over an arbitrary past
 * range can never advance or rewind last_ledger_sequence - only the live
 * poller (insertEventBatch, driven strictly by lastLedger+1..currentLedger)
 * is allowed to move that pointer. Rows still go through INSERT OR IGNORE
 * against the same UNIQUE(contract_id, ledger_sequence, event_type)
 * constraint, so re-running a historical import is idempotent exactly like
 * the live poller.
 *
 * Returns the number of rows actually inserted (excludes rows ignored as
 * duplicates).
 *
 * Superseded by the range-validating overload defined later in this file,
 * which every caller uses.
 */

// ---------------------------------------------------------------------------
// Event queries
// ---------------------------------------------------------------------------

export interface JobSummary {
  contract_id: string;
  role: "client" | "freelancer" | "arbiter" | "unknown";
  milestone_count: number;
  latest_event_type: string;
  latest_ledger: number;
  latest_timestamp: number | null;
}

export interface PaginatedJobs {
  jobs: JobSummary[];
  total: number;
  page: number;
  limit: number;
  nextCursor: string | null;
}

export interface ByWalletFilters {
  role?: "client" | "freelancer" | "arbiter";
  state?: "open" | "closed";
  q?: string;
  cursor?: string;
}

/**
 * Compute the exclusive upper bound for a binary prefix range scan
 * (`col >= prefix AND col < upper`), allowing SQLite to use B-tree indexes
 * with bound parameters (#1180).
 */
function prefixUpperBound(prefix: string): string | null {
  for (let i = prefix.length - 1; i >= 0; i--) {
    const code = prefix.charCodeAt(i);
    if (code < 0xffff) {
      return prefix.slice(0, i) + String.fromCharCode(code + 1);
    }
  }
  return null;
}

/**
 * Latest-event discriminators that end a job (#958). A job is "closed" when
 * its most recent indexed event is one of these; otherwise it is "open".
 * Kept in sync with the documented definition in docs/openapi.yaml.
 */
export const TERMINAL_JOB_EVENT_TYPES = [
  "adminexc",
  "adtxrfd",
  "adtxrls",
  "arbsplit",
  "cancel",
  "cxlappr",
  "cxlspref",
  "msadmref",
  "msadmrel",
  "resolve",
  "sprefnet",
  "splitref",
  "sweep",
  "twspltref",
  "unaccref",
  "withdraw",
] as const;

const TERMINAL_EVENT_SQL = TERMINAL_JOB_EVENT_TYPES.map(
  (eventType) => `'${eventType}'`,
).join(", ");

/**
 * Shared CTEs and bind parameters for the wallet job count/page queries.
 * Exported so the EXPLAIN QUERY PLAN assertion in the tests checks the real
 * query rather than a hand-written approximation (#958).
 */
export function buildWalletJobsQuery(
  address: string,
  filters: ByWalletFilters = {},
): { ctes: string; params: Array<string | null> } {
  const { role = null, state = null } = filters;
  const trimmedQ = typeof filters.q === "string" && filters.q.trim().length > 0
    ? filters.q.trim()
    : null;

  if (trimmedQ !== null) {
    const upper = prefixUpperBound(trimmedQ);
    const contractRange =
      upper !== null
        ? "contract_id >= ? AND contract_id < ?"
        : "contract_id >= ?";
    const addressRange =
      upper !== null
        ? "address >= ? AND address < ?"
        : "address >= ?";
    const qParams: string[] =
      upper !== null
        ? [trimmedQ, upper, trimmedQ, upper]
        : [trimmedQ, trimmedQ];

    const ctes = `WITH wallet_contracts AS (
       SELECT
         contract_id,
         CASE
           WHEN MAX(role = 'client') = 1 THEN 'client'
           WHEN MAX(role = 'freelancer') = 1 THEN 'freelancer'
           WHEN MAX(role = 'arbiter') = 1 THEN 'arbiter'
           ELSE 'unknown'
         END AS role
       FROM job_participants
       WHERE address = ?
       GROUP BY contract_id
     ),
     q_matches AS (
       SELECT contract_id
       FROM job_participants
       WHERE ${contractRange}
       UNION
       SELECT contract_id
       FROM job_participants
       WHERE ${addressRange}
     ),
     scoped_contracts AS (
       SELECT wc.contract_id, wc.role
       FROM wallet_contracts wc
       JOIN q_matches qm ON qm.contract_id = wc.contract_id
     ),
     ranked_events AS (
       SELECT
         e.contract_id,
         e.event_type,
         e.ledger_sequence,
         e.timestamp,
         e.data_json,
         ROW_NUMBER() OVER (
           PARTITION BY e.contract_id
           ORDER BY e.ledger_sequence DESC, e.id DESC
         ) AS rn_desc,
         ROW_NUMBER() OVER (
           PARTITION BY e.contract_id
           ORDER BY e.ledger_sequence ASC, e.id ASC
         ) AS rn_asc
       FROM events e
       JOIN scoped_contracts wc ON wc.contract_id = e.contract_id
     ),
     filtered_contracts AS (
       SELECT wc.contract_id, wc.role
       FROM scoped_contracts wc
       JOIN ranked_events l ON l.contract_id = wc.contract_id AND l.rn_desc = 1
       WHERE (? IS NULL OR wc.role = ?)
         AND (? IS NULL
              OR (? = 'closed' AND l.event_type IN (${TERMINAL_EVENT_SQL}))
              OR (? = 'open' AND l.event_type NOT IN (${TERMINAL_EVENT_SQL})))
     )`;
    return { ctes, params: [address, ...qParams, role, role, state, state, state] };
  }

  const ctes = `WITH wallet_contracts AS (
       SELECT
         contract_id,
         CASE
           WHEN MAX(role = 'client') = 1 THEN 'client'
           WHEN MAX(role = 'freelancer') = 1 THEN 'freelancer'
           WHEN MAX(role = 'arbiter') = 1 THEN 'arbiter'
           ELSE 'unknown'
         END AS role
       FROM job_participants
       WHERE address = ?
       GROUP BY contract_id
     ),
     ranked_events AS (
       SELECT
         e.contract_id,
         e.event_type,
         e.ledger_sequence,
         e.timestamp,
         e.data_json,
         ROW_NUMBER() OVER (
           PARTITION BY e.contract_id
           ORDER BY e.ledger_sequence DESC, e.id DESC
         ) AS rn_desc,
         ROW_NUMBER() OVER (
           PARTITION BY e.contract_id
           ORDER BY e.ledger_sequence ASC, e.id ASC
         ) AS rn_asc
       FROM events e
       JOIN wallet_contracts wc ON wc.contract_id = e.contract_id
     ),
     filtered_contracts AS (
       SELECT wc.contract_id, wc.role
       FROM wallet_contracts wc
       JOIN ranked_events l ON l.contract_id = wc.contract_id AND l.rn_desc = 1
       WHERE (? IS NULL OR wc.role = ?)
         AND (? IS NULL
              OR (? = 'closed' AND l.event_type IN (${TERMINAL_EVENT_SQL}))
              OR (? = 'open' AND l.event_type NOT IN (${TERMINAL_EVENT_SQL})))
     )`;
  return { ctes, params: [address, role, role, state, state, state] };
}

/**
 * Optimized wallet query (#87).
 *
 * Instead of loading all matching rows into JS memory and grouping there,
 * we push the filtering, grouping, and pagination entirely into SQLite using
 * the built-in JSON1 extension (json_extract).  Only the page we need is
 * returned from the database engine.
 *
 * The query:
 *   1. Finds the contracts a wallet belongs to by matching $.client /
 *      $.freelancer / $.arbiter on each contract's INIT event (the earliest
 *      row per contract) – later events such as fund/deliver never carry
 *      those fields, so matching the latest event drops jobs after any
 *      activity (#610).
 *   2. Keeps exactly one row per contract_id: the most-recent event by
 *      (ledger_sequence DESC, id DESC) for latest_event_type/latest_ledger/
 *      latest_timestamp, so contracts with several events in their latest
 *      ledger never duplicate a job.
 *   3. Determines role from the init event with a CASE expression in SQL.
 *      Precedence when a wallet holds several roles on one job:
 *      client > freelancer > arbiter.
 *   4. Reads milestone_count from the init event's $.milestone_count
 *      (falling back to a $.milestones array length for older fixtures).
 *   5. Applies LIMIT / OFFSET inside the engine, so memory footprint is O(page).
 *   6. Optional role/state filters (#958) are applied before counting and
 *      pagination, and are part of the cache key.
 */
export async function getJobsByWallet(
  address: string,
  page: number = 1,
  limit: number = 10,
  filters: ByWalletFilters = {},
): Promise<PaginatedJobs> {
  const safePage = Math.max(1, page);
  const safeLimit = Math.max(1, limit);
  const { role = null, state = null, cursor = null } = filters;
  const trimmedQ = typeof filters.q === "string" && filters.q.trim().length > 0
    ? filters.q.trim()
    : null;
  const decodedCursor = cursor ? decodeWalletJobsCursor(cursor) : null;
  if (cursor && !decodedCursor) {
    throw new Error("Invalid pagination cursor");
  }
  const cacheKey = `${address.trim().toLowerCase()}::${safePage}::${safeLimit}::${role ?? ""}::${state ?? ""}::${trimmedQ ?? ""}::${cursor ?? ""}`;

  const cachedResult = jobsByWalletCache.get<PaginatedJobs>(cacheKey);
  if (cachedResult !== undefined) {
    return cachedResult;
  }

  const inFlightResult = inFlightJobsByWalletRequests.get(cacheKey);
  if (inFlightResult) {
    return await inFlightResult;
  }

  const pendingResult = (async () => {
    const db = getDb();
    const offset = (safePage - 1) * safeLimit;
    const { ctes: walletCtes, params: filterParams } = buildWalletJobsQuery(
      address,
      { role: role ?? undefined, state: state ?? undefined, q: trimmedQ ?? undefined },
    );

    const countRow = db
      .prepare(`${walletCtes} SELECT COUNT(*) AS cnt FROM filtered_contracts`)
      .get(...filterParams) as { cnt: number };

    const total = countRow?.cnt ?? 0;

    type WalletJobRow = {
      contract_id: string;
      latest_event_type: string;
      latest_ledger: number;
      latest_timestamp: number;
      role: "client" | "freelancer" | "arbiter" | "unknown";
      init_data: string | null;
      summary_milestone_count?: number | null;
    };

    const rows = (
      decodedCursor !== null
        ? db
            .prepare(
              `${walletCtes}
               SELECT
                 fc.contract_id,
                 fc.role,
                 l.event_type      AS latest_event_type,
                 l.ledger_sequence AS latest_ledger,
                 l.timestamp       AS latest_timestamp,
                 -- milestone_count comes from job_summary if available, falling back
                 -- to the latest get_job snapshot, and then to init_data (#889).
                 i.data_json       AS init_data,
                 js.milestone_count AS summary_milestone_count
               FROM filtered_contracts fc
               JOIN ranked_events l ON l.contract_id = fc.contract_id AND l.rn_desc = 1
               LEFT JOIN ranked_events i ON i.contract_id = fc.contract_id AND i.rn_asc = 1
               LEFT JOIN job_summary js ON js.contract_id = fc.contract_id
               WHERE (l.ledger_sequence < ? OR (l.ledger_sequence = ? AND fc.contract_id > ?))
               ORDER BY l.ledger_sequence DESC, fc.contract_id ASC
               LIMIT ?`,
            )
            .all(
              ...filterParams,
              decodedCursor.latestLedger,
              decodedCursor.latestLedger,
              decodedCursor.contractId,
              safeLimit + 1,
            )
        : db
            .prepare(
              `${walletCtes}
               SELECT
                 fc.contract_id,
                 fc.role,
                 l.event_type      AS latest_event_type,
                 l.ledger_sequence AS latest_ledger,
                 l.timestamp       AS latest_timestamp,
                 -- milestone_count comes from job_summary if available, falling back
                 -- to the latest get_job snapshot, and then to init_data (#889).
                 i.data_json       AS init_data,
                 js.milestone_count AS summary_milestone_count
               FROM filtered_contracts fc
               JOIN ranked_events l ON l.contract_id = fc.contract_id AND l.rn_desc = 1
               LEFT JOIN ranked_events i ON i.contract_id = fc.contract_id AND i.rn_asc = 1
               LEFT JOIN job_summary js ON js.contract_id = fc.contract_id
               ORDER BY l.ledger_sequence DESC, fc.contract_id ASC
               LIMIT ? OFFSET ?`,
            )
            .all(...filterParams, safeLimit + 1, offset)
    ) as WalletJobRow[];

    const hasMore = rows.length > safeLimit;
    const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;

    const jobs: JobSummary[] = pageRows.map((row) => {
      let milestoneCount = 0;

      // 1. Check job-state cache (Option B: latest get_job snapshot if present)
      const cached = jobStateCache.get<CachedJobSnapshot>(row.contract_id);
      let snapshotCount: number | null = null;
      if (cached) {
        if (Array.isArray(cached.milestones)) {
          snapshotCount = cached.milestones.length;
        } else if (typeof cached.milestoneCount === "number" && Number.isFinite(cached.milestoneCount)) {
          snapshotCount = Math.max(0, Math.floor(cached.milestoneCount));
        } else if (typeof cached.milestone_count === "number" && Number.isFinite(cached.milestone_count)) {
          snapshotCount = Math.max(0, Math.floor(cached.milestone_count));
        }
      }

      if (snapshotCount !== null && snapshotCount >= 0) {
        milestoneCount = snapshotCount;
        // Seed / correct job_summary for future reads when init was missed
        try {
          setJobSummaryMilestoneCount(row.contract_id, milestoneCount, db);
        } catch {
          // ignore write errors during read
        }
      } else if (
        typeof row.summary_milestone_count === "number" &&
        row.summary_milestone_count !== null &&
        row.summary_milestone_count >= 0
      ) {
        milestoneCount = row.summary_milestone_count;
      } else if (row.init_data) {
        try {
          const parsed = JSON.parse(row.init_data) as Record<string, unknown>;
          const direct = parsed["milestone_count"];
          if (typeof direct === "number" && Number.isFinite(direct)) {
            milestoneCount = Math.max(0, Math.floor(direct));
          } else if (typeof direct === "string" && /^\d+$/.test(direct.trim())) {
            milestoneCount = parseInt(direct.trim(), 10);
          } else {
            milestoneCount = Array.isArray(parsed["milestones"])
              ? (parsed["milestones"] as unknown[]).length
              : 0;
          }
        } catch {
          // unparseable – leave milestone_count as 0
        }
      }

      // Bounds safety: guard against negative counts
      milestoneCount = Math.max(0, milestoneCount);

      return {
        contract_id: row.contract_id,
        role: row.role,
        milestone_count: milestoneCount,
        latest_event_type: row.latest_event_type,
        latest_ledger: row.latest_ledger,
        latest_timestamp: row.latest_timestamp,
      };
    });

    const nextCursor =
      hasMore && jobs.length > 0
        ? encodeWalletJobsCursor(
            jobs[jobs.length - 1].latest_ledger,
            jobs[jobs.length - 1].contract_id,
          )
        : null;

    const result: PaginatedJobs = {
      jobs,
      total,
      page: safePage,
      limit: safeLimit,
      nextCursor,
    };
    safeCacheSet(jobsByWalletCache, cacheKey, result);
    return result;
  })();

  inFlightJobsByWalletRequests.set(cacheKey, pendingResult);

  try {
    return await pendingResult;
  } finally {
    inFlightJobsByWalletRequests.delete(cacheKey);
  }
}

export interface WalletActivityItem {
  id: number;
  type: string;
  summary: string;
  contractId: string;
  milestoneIndex?: number;
  ledger: number;
  timestamp: number | null;
  txHash: string | null;
  actorRole: string | null;
}

export interface WalletActivityResult {
  activity: WalletActivityItem[];
}

export function formatActivitySummary(
  eventType: string,
  milestoneIndex?: number,
): string {
  const type = eventType.toLowerCase();
  const hasMilestone = milestoneIndex !== undefined;

  switch (type) {
    case "deliver":
    case "delivered":
      return hasMilestone
        ? `Milestone ${milestoneIndex} marked delivered`
        : "Milestone marked delivered";
    case "approve":
    case "approved":
      return hasMilestone
        ? `Milestone ${milestoneIndex} approved`
        : "Milestone approved";
    case "dispute":
    case "dispute_raised":
      return hasMilestone
        ? `Milestone ${milestoneIndex} disputed`
        : "Dispute raised";
    case "claim":
      return hasMilestone
        ? `Milestone ${milestoneIndex} claimed`
        : "Milestone claimed";
    case "resolve":
    case "dispute_resolved":
      return hasMilestone
        ? `Milestone ${milestoneIndex} dispute resolved`
        : "Dispute resolved";
    case "arbsplit":
      return hasMilestone
        ? `Milestone ${milestoneIndex} dispute split by arbiter`
        : "Dispute split by arbiter";
    case "dispescal":
      return hasMilestone
        ? `Milestone ${milestoneIndex} dispute escalated`
        : "Dispute escalated";
    case "partial_release":
      return hasMilestone
        ? `Milestone ${milestoneIndex} partially released`
        : "Partial payment released";
    case "extend":
      return hasMilestone
        ? `Milestone ${milestoneIndex} deadline extended`
        : "Deadline extended";
    case "evidence":
      return hasMilestone
        ? `Evidence submitted for milestone ${milestoneIndex}`
        : "Evidence submitted";
    case "m_ext":
      return hasMilestone
        ? `Milestone ${milestoneIndex} extended`
        : "Milestone extended";
    case "m_extcns":
      return hasMilestone
        ? `Milestone ${milestoneIndex} extension consented`
        : "Milestone extension consented";
    case "ms_add":
      return "Milestone added";
    case "ms_reduce":
      return "Milestone reduced";
    case "msadmref":
      return hasMilestone
        ? `Milestone ${milestoneIndex} admin refunded`
        : "Milestone admin refunded";
    case "msadmrel":
      return hasMilestone
        ? `Milestone ${milestoneIndex} admin released`
        : "Milestone admin released";
    case "msfund":
      return hasMilestone
        ? `Milestone ${milestoneIndex} funded`
        : "Milestone funded";
    case "mslock":
      return hasMilestone
        ? `Milestone ${milestoneIndex} locked`
        : "Milestone locked";
    case "msrev":
      return hasMilestone
        ? `Milestone ${milestoneIndex} reviewed`
        : "Milestone reviewed";
    case "epalloc":
      return hasMilestone
        ? `Early payout allocated for milestone ${milestoneIndex}`
        : "Early payout allocated";
    case "epclaim":
      return hasMilestone
        ? `Early payout claimed for milestone ${milestoneIndex}`
        : "Early payout claimed";
    case "epspltref":
      return "Early payout split refund";
    case "fund":
    case "funded":
      return "Escrow funded";
    case "init":
    case "initialized":
      return "Escrow initialized";
    case "cancel":
      return "Contract cancelled";
    case "cancelrev":
      return "Cancellation reviewed";
    case "cxlappr":
      return "Cancellation approved";
    case "cxlspref":
      return "Cancellation split refunded";
    case "withdraw":
      return "Funds withdrawn";
    case "sweep":
      return "Excess funds swept";
    case "pause":
      return "Contract paused";
    case "resume":
      return "Contract resumed";
    case "acceptarb":
      return "Arbiter accepted assignment";
    case "acceptjob":
      return "Job accepted";
    case "arbchg":
      return "Arbiter changed";
    case "rolechg":
      return "Participant role changed";
    case "freerot":
      return "Freelancer rotated";
    case "upgrade":
      return "Contract upgraded";
    case "migrate":
      return "Contract migrated";
    case "admin":
      return "Admin action performed";
    case "admincxl":
      return "Contract cancelled by admin";
    case "adminexc":
      return "Admin execution completed";
    case "adminprp":
      return "Admin proposal created";
    case "admovrf":
      return "Admin override refund";
    case "admovrls":
      return "Admin override release";
    case "admstrm":
      return "Admin stream action";
    case "adtwsplt":
      return "Admin twin split executed";
    case "adtxrfd":
      return "Admin tax refund executed";
    case "adtxrls":
      return "Admin tax release executed";
    case "adcovls":
      return "Admin cover released";
    case "adcovrf":
      return "Admin cover refunded";
    case "emoverrid":
      return "Emergency override executed";
    case "empause":
      return "Contract paused for emergency";
    case "emunpause":
      return "Contract unpaused from emergency";
    case "intyield":
      return "Interest yield distributed";
    case "iyspltref":
      return "Interest yield split refund";
    case "msigappr":
      return "Multisig approved";
    case "msigcfg":
      return "Multisig configured";
    case "msigcfgp":
      return "Multisig config proposed";
    case "msigcfgx":
      return "Multisig config executed";
    case "msiginit":
      return "Multisig initialized";
    case "p_strcns":
      return "Payment stream consented";
    case "p_stream":
      return "Payment streamed";
    case "pf_lock":
      return "Platform fee locked";
    case "pf_ovr":
      return "Platform fee override";
    case "pf_set":
      return "Platform fee set";
    case "pf_split":
      return "Platform fee split";
    case "splitref":
      return "Split refund executed";
    case "sprefnet":
      return "Split refund net settled";
    case "taxpaid":
      return "Tax paid";
    case "taxrcpt":
      return "Tax receipt generated";
    case "taxwh":
      return "Tax withheld";
    case "taxwith":
      return "Tax withdrawn";
    case "twspltref":
      return "Twin split refund executed";
    case "unaccref":
      return "Unaccepted refund executed";
    case "wldel":
      return "Token removed from whitelist";
    case "wtok":
      return "Whitelisted token updated";
    case "yldacc":
      return "Yield accrued";
    case "yldcons":
      return "Yield distribution consented";
    case "yldlock":
      return "Yield locked";
    case "yldrate":
      return "Yield rate updated";
    case "yldset":
      return "Yield parameters set";
    case "yldunlock":
      return "Yield unlocked";
    default: {
      const clean = type.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
      return hasMilestone ? `Milestone ${milestoneIndex} ${clean}` : clean;
    }
  }
}

export function extractMilestoneIndex(data: Record<string, unknown>): number | undefined {
  const candidates = [
    data["milestone_index"],
    data["milestoneIndex"],
    data["index"],
    data["milestone"],
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 0) {
      return candidate;
    }
    if (typeof candidate === "string" && /^\d+$/.test(candidate.trim())) {
      return parseInt(candidate.trim(), 10);
    }
  }
  return undefined;
}

export function extractEventActor(
  eventType: string,
  data: Record<string, unknown>,
): string | null {
  const directCandidates = [
    data["actor"],
    data["caller"],
    data["by"],
    data["approved_by"],
    data["approvedBy"],
    data["delivered_by"],
    data["deliveredBy"],
    data["disputed_by"],
    data["disputedBy"],
    data["resolved_by"],
    data["resolvedBy"],
    data["claimed_by"],
    data["claimedBy"],
    data["initiator"],
    data["sender"],
    data["signer"],
    data["sourceAddress"],
    data["source_address"],
  ];
  for (const candidate of directCandidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }

  const type = eventType.toLowerCase();
  if (type === "deliver" || type === "delivered") {
    if (typeof data["freelancer"] === "string" && data["freelancer"].trim().length > 0) {
      return data["freelancer"].trim();
    }
    if (typeof data["worker"] === "string" && data["worker"].trim().length > 0) {
      return data["worker"].trim();
    }
  } else if (type === "approve" || type === "approved") {
    if (typeof data["client"] === "string" && data["client"].trim().length > 0) {
      return data["client"].trim();
    }
  } else if (type === "claim") {
    if (typeof data["freelancer"] === "string" && data["freelancer"].trim().length > 0) {
      return data["freelancer"].trim();
    }
    if (typeof data["worker"] === "string" && data["worker"].trim().length > 0) {
      return data["worker"].trim();
    }
  } else if (type === "resolve" || type === "dispute_resolved" || type === "arbsplit") {
    if (typeof data["arbiter"] === "string" && data["arbiter"].trim().length > 0) {
      return data["arbiter"].trim();
    }
  } else if (type === "fund" || type === "funded" || type === "init" || type === "initialized") {
    if (typeof data["client"] === "string" && data["client"].trim().length > 0) {
      return data["client"].trim();
    }
  }

  if (typeof data["from"] === "string" && data["from"].trim().length > 0) {
    return data["from"].trim();
  }

  return null;
}

export function buildWalletActivityQuery(
  address: string,
  options: { since?: number | null; limit?: number } = {},
): { query: string; params: unknown[] } {
  const { since = null, limit = null } = options;
  const limitClause = limit !== null ? " LIMIT ?" : "";
  const query = `SELECT DISTINCT
    e.id,
    e.contract_id,
    e.event_type,
    e.ledger_sequence,
    e.timestamp,
    e.data_json,
    e.tx_hash
  FROM job_participants jp
  JOIN events e ON e.contract_id = jp.contract_id
  WHERE jp.address = ?
    AND (? IS NULL OR e.id > ?)
  ORDER BY e.id DESC${limitClause}`;

  const params = limit !== null ? [address, since, since, limit] : [address, since, since];
  return { query, params };
}

export async function getWalletActivity(
  address: string,
  options: { since?: number; limit?: number } = {},
): Promise<WalletActivityResult> {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(100, options.limit ?? 50));
  const since =
    options.since !== undefined && Number.isInteger(options.since) && options.since >= 0
      ? options.since
      : null;

  const normalizedAddress = address.trim();
  const { query, params } = buildWalletActivityQuery(normalizedAddress, { since });
  const stmt = db.prepare(query);

  const getParticipantsStmt = db.prepare(
    `SELECT address, role FROM job_participants WHERE contract_id = ?`,
  );

  const contractParticipantsCache = new Map<string, Map<string, string>>();

  function getContractParticipants(contractId: string): Map<string, string> {
    let cached = contractParticipantsCache.get(contractId);
    if (!cached) {
      cached = new Map<string, string>();
      const rows = getParticipantsStmt.all(contractId) as Array<{ address: string; role: string }>;
      const priorityOrder: Record<string, number> = { client: 3, freelancer: 2, arbiter: 1 };
      for (const row of rows) {
        const addr = row.address.trim();
        const existingRole = cached.get(addr);
        if (!existingRole || (priorityOrder[row.role] ?? 0) > (priorityOrder[existingRole] ?? 0)) {
          cached.set(addr, row.role);
        }
      }
      contractParticipantsCache.set(contractId, cached);
    }
    return cached;
  }

  const items: WalletActivityItem[] = [];

  for (const row of stmt.iterate(...params) as Iterable<{
    id: number;
    contract_id: string;
    event_type: string;
    ledger_sequence: number;
    timestamp: number | null;
    data_json: string;
    tx_hash: string | null;
  }>) {
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(row.data_json) as Record<string, unknown>;
    } catch {
      data = {};
    }

    const actor = extractEventActor(row.event_type, data);
    if (actor && actor.toLowerCase() === normalizedAddress.toLowerCase()) {
      continue;
    }

    let actorRole: string | null = null;
    if (actor) {
      const participants = getContractParticipants(row.contract_id);
      actorRole = participants.get(actor) ?? null;
    }

    const milestoneIndex = extractMilestoneIndex(data);
    const summary = formatActivitySummary(row.event_type, milestoneIndex);

    items.push({
      id: row.id,
      type: row.event_type,
      summary,
      contractId: row.contract_id,
      ...(milestoneIndex !== undefined ? { milestoneIndex } : {}),
      ledger: row.ledger_sequence,
      timestamp: row.timestamp ?? null,
      txHash: row.tx_hash ?? null,
      actorRole,
    });

    if (items.length >= safeLimit) {
      break;
    }
  }

  return { activity: items };
}

export interface EventDbRow {
  id: number;
  contract_id: string;
  event_type: string;
  ledger_sequence: number;
  timestamp: number | null;
  data_json: string;
  /** Transaction hash of the event (#700); null for older rows. */
  tx_hash?: string | null;
  /** Stable RPC event id (#607); legacy rows carry a synthetic id. */
  event_id?: string | null;
  created_at: string;
  /**
   * Camel-case alias of `tx_hash`, so API consumers can read `txHash`
   * directly (#700).
   */
  txHash?: string | null;
}

export interface PaginatedEvents {
  events: EventDbRow[];
  total: number;
  page: number;
  limit: number;
  nextCursor: string | null;
}

/** Options added for the versioned history endpoint (#932). */
export interface EventHistoryOptions {
  order?: "asc" | "desc";
  before?: number | null;
  after?: number | null;
  includeTotal?: boolean;
  eventTypes?: string[];
}

function parseEventCursor(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function getEventsByContract(
  contractId: string,
  page: number = 1,
  limit: number = 10,
  options: EventHistoryOptions = {},
): PaginatedEvents {
  const db = getDb();
  const safePage = Math.max(1, page);
  const safeLimit = Math.max(1, Math.min(100, limit));
  const offset = (safePage - 1) * safeLimit;
  const direction = options.order === "desc" ? "DESC" : "ASC";
  const beforeId = parseEventCursor(options.before);
  const afterId = parseEventCursor(options.after);
  const includeTotal = options.includeTotal !== false;
  const eventTypes = options.eventTypes?.filter(Boolean) ?? [];

  // A cursor is a row id, but ordering is by (ledger_sequence, id), so fetch
  // the cursor row's sort key and compare the tuple. This keeps continuation
  // stable even when old-ledger events arrive between pages.
  const cursorBounds = (cursorId: number | null): { ledger: number | null; id: number | null } => {
    if (cursorId === null) return { ledger: null, id: null };
    const row = db
      .prepare("SELECT ledger_sequence, id FROM events WHERE id = ?")
      .get(cursorId) as { ledger_sequence: number; id: number } | undefined;
    return row ? { ledger: row.ledger_sequence, id: row.id } : { ledger: null, id: null };
  };
  const before = cursorBounds(beforeId);
  const after = cursorBounds(afterId);

  const eventTypeClause =
    eventTypes.length > 0
      ? `AND event_type IN (${eventTypes.map(() => "?").join(", ")})`
      : "";

  const cursorClauses = [
    `(? IS NULL OR ledger_sequence < ?
      OR (ledger_sequence = ? AND id < ?))`,
    `(? IS NULL OR ledger_sequence > ?
      OR (ledger_sequence = ? AND id > ?))`,
  ];

  const baseParams: unknown[] = [
    contractId,
    ...eventTypes,
    before.ledger,
    before.ledger,
    before.ledger,
    before.id,
    after.ledger,
    after.ledger,
    after.ledger,
    after.id,
  ];

  const rows = db
    .prepare(
      `SELECT * FROM events
       WHERE contract_id = ?
         ${eventTypeClause}
         AND ${cursorClauses[0]}
         AND ${cursorClauses[1]}
       ORDER BY ledger_sequence ${direction}, id ${direction}
       LIMIT ? OFFSET ?`
    )
    .all(...baseParams, safeLimit + 1, offset) as EventDbRow[];

  const hasMore = rows.length > safeLimit;
  const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;

  // Expose the transaction hash under its camel-case name as well, so the
  // history endpoint can hand it straight to a block explorer (#700).
  const events = pageRows.map((row) => ({
    ...row,
    txHash: row.tx_hash ?? null,
  }));
  const nextCursor = hasMore ? String(events[events.length - 1].id) : null;

  let total = 0;
  if (includeTotal) {
    const totalRow = db
      .prepare(
        `SELECT COUNT(*) as count FROM events WHERE contract_id = ? ${eventTypeClause}`,
      )
      .get(contractId, ...eventTypes) as { count: number };
    total = totalRow.count;
  }

  return {
    events,
    total,
    page: safePage,
    limit: safeLimit,
    nextCursor,
  };
}

/**
 * Streams every indexed event for a contract in chronological order (#959).
 * Uses `iterate()` so callers can emit rows without buffering the full set.
 */
export function iterateEventsByContract(
  contractId: string,
): IterableIterator<EventDbRow> {
  const db = getDb();
  return db
    .prepare(
      `SELECT * FROM events
       WHERE contract_id = ?
       ORDER BY ledger_sequence ASC, id ASC`
    )
    .iterate(contractId) as IterableIterator<EventDbRow>;
}

export interface PlatformStats extends PlatformTotals {
  updatedAt: string;
}

let platformStatsCache: { value: PlatformStats; expiresAt: number } | null = null;

/** Platform totals, read from `platform_stats` and cached for a minute (#1085). */
export function getPlatformStats(nowMs = Date.now()): PlatformStats {
  if (platformStatsCache && platformStatsCache.expiresAt > nowMs) {
    return platformStatsCache.value;
  }
  const value: PlatformStats = {
    ...readPlatformTotals(getDb()),
    updatedAt: new Date(nowMs).toISOString(),
  };
  platformStatsCache = { value, expiresAt: nowMs + 60_000 };
  return value;
}

export function resetPlatformStatsCache(): void {
  platformStatsCache = null;
}

// ---------------------------------------------------------------------------
// Admin overview: job state counts + 30-day daily volume series (#1174)
// ---------------------------------------------------------------------------

interface AdminOverviewDay {
  /** UTC calendar date in YYYY-MM-DD format. */
  date: string;
  jobsCreated: number;
  funded: Record<string, string>;
  released: Record<string, string>;
}

export interface AdminOverview {
  jobs: {
    open: number;
    closed: number;
    disputed: number;
  };
  days: AdminOverviewDay[];
  updatedAt: string;
}

const ADMIN_OVERVIEW_DAYS = 30;
const ADMIN_OVERVIEW_DAY_SECONDS = 86_400;
const ADMIN_OVERVIEW_CACHE_TTL_MS = 5 * 60_000;

const OVERVIEW_CREATED_TYPES = new Set(["init", "initialized"]);
const OVERVIEW_FUNDED_TYPES = new Set(["fund", "msfund"]);
const OVERVIEW_RELEASED_TYPES = new Set(["approve", "claim"]);

let adminOverviewCache: { value: AdminOverview; cachedAt: number; expiresAt: number } | null = null;

export function resetAdminOverviewCache(): void {
  adminOverviewCache = null;
}

/**
 * Shared SQL queries and bind parameters for `getAdminOverview` (#1174).
 * Exported so EXPLAIN QUERY PLAN assertions verify the real statements.
 */
export function buildAdminOverviewQueries(
  now: Date | number = Date.now(),
  factoryId: string | null = config.factoryContractId ?? null,
): {
  windowStartSec: number;
  windowEndSec: number;
  jobStatesSql: string;
  jobStatesParams: Array<string | null>;
  openDisputesSql: string;
  openDisputesParams: Array<string | null>;
  dailyEventsSql: string;
  dailyEventsParams: number[];
  contractTokenSql: string;
} {
  const nowMs = now instanceof Date ? now.getTime() : now;
  const nowSec = Math.floor(nowMs / 1000);
  const todayStartSec =
    Math.floor(nowSec / ADMIN_OVERVIEW_DAY_SECONDS) * ADMIN_OVERVIEW_DAY_SECONDS;
  const windowStartSec =
    todayStartSec - (ADMIN_OVERVIEW_DAYS - 1) * ADMIN_OVERVIEW_DAY_SECONDS;
  const windowEndSec = todayStartSec + ADMIN_OVERVIEW_DAY_SECONDS;

  const jobStatesSql = `WITH latest_ledger AS (
      SELECT contract_id, MAX(ledger_sequence) AS max_ledger
      FROM events
      GROUP BY contract_id
    ),
    latest_row AS (
      SELECT e.contract_id, MAX(e.id) AS max_id
      FROM latest_ledger ll
      JOIN events e
        ON e.contract_id = ll.contract_id
       AND e.ledger_sequence = ll.max_ledger
      GROUP BY e.contract_id
    )
    SELECT
      COALESCE(SUM(CASE WHEN e.event_type IN (${TERMINAL_EVENT_SQL}) THEN 1 ELSE 0 END), 0) AS closed,
      COALESCE(SUM(CASE WHEN e.event_type NOT IN (${TERMINAL_EVENT_SQL}) THEN 1 ELSE 0 END), 0) AS open
    FROM latest_row lr
    JOIN events e ON e.id = lr.max_id
    WHERE e.event_type != 'created'
      AND (? IS NULL OR e.contract_id != ?)`;

  const openDisputesSql = `WITH dispute_marks AS (
      SELECT
        contract_id,
        COALESCE(CAST(json_extract(data_json, '$.milestone_index') AS TEXT), '') AS milestone_key,
        event_type,
        ROW_NUMBER() OVER (
          PARTITION BY contract_id, COALESCE(CAST(json_extract(data_json, '$.milestone_index') AS TEXT), '')
          ORDER BY ledger_sequence DESC, id DESC
        ) AS rn
      FROM events
      WHERE event_type IN ('dispute', 'resolve', 'arbsplit', 'dispescal')
        AND (? IS NULL OR contract_id != ?)
    )
    SELECT COUNT(DISTINCT contract_id) AS disputed
    FROM dispute_marks
    WHERE rn = 1 AND event_type = 'dispute'`;

  const dailyEventsSql = `SELECT contract_id, event_type, timestamp, data_json
    FROM events
    WHERE event_type IN ('init', 'initialized', 'fund', 'msfund', 'approve', 'claim')
      AND timestamp IS NOT NULL
      AND timestamp >= ?
      AND timestamp < ?`;

  const contractTokenSql = `SELECT data_json
    FROM events
    WHERE contract_id = ?
      AND event_type IN ('init', 'initialized', 'fund', 'msfund')
      AND json_extract(data_json, '$.token') IS NOT NULL
    ORDER BY ledger_sequence ASC, id ASC
    LIMIT 1`;

  return {
    windowStartSec,
    windowEndSec,
    jobStatesSql,
    jobStatesParams: [factoryId, factoryId],
    openDisputesSql,
    openDisputesParams: [factoryId, factoryId],
    dailyEventsSql,
    dailyEventsParams: [windowStartSec, windowEndSec],
    contractTokenSql,
  };
}

function parseOverviewAmount(data: Record<string, unknown>): bigint {
  for (const key of ["amount", "total_amount", "amount_released", "value"]) {
    const v = data[key];
    if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return BigInt(v.trim());
    if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  }
  return 0n;
}

function parseOverviewToken(data: Record<string, unknown> | null): string | null {
  const token = data?.token;
  return typeof token === "string" && token.length > 0 ? token : null;
}

/**
 * Job counts by state (`open`, `closed`, `disputed`) plus a 30-day UTC daily
 * series of created jobs and funded/released volume per token, cached for
 * 5 minutes (#1174).
 */
export function getAdminOverview(now: Date | number = Date.now()): AdminOverview {
  const nowMs = now instanceof Date ? now.getTime() : now;
  if (
    adminOverviewCache &&
    nowMs >= adminOverviewCache.cachedAt &&
    nowMs < adminOverviewCache.expiresAt
  ) {
    return adminOverviewCache.value;
  }

  const db = getDb();
  const q = buildAdminOverviewQueries(nowMs);

  const stateRow = db.prepare(q.jobStatesSql).get(...q.jobStatesParams) as
    | { open: number; closed: number }
    | undefined;
  const disputeRow = db.prepare(q.openDisputesSql).get(...q.openDisputesParams) as
    | { disputed: number }
    | undefined;

  const buckets: Array<{
    date: string;
    jobsCreated: number;
    funded: Map<string, bigint>;
    released: Map<string, bigint>;
  }> = [];

  for (let i = 0; i < ADMIN_OVERVIEW_DAYS; i++) {
    const dayStartSec = q.windowStartSec + i * ADMIN_OVERVIEW_DAY_SECONDS;
    buckets.push({
      date: new Date(dayStartSec * 1000).toISOString().slice(0, 10),
      jobsCreated: 0,
      funded: new Map<string, bigint>(),
      released: new Map<string, bigint>(),
    });
  }

  const contractTokenStmt = db.prepare(q.contractTokenSql);
  const tokenCache = new Map<string, string>();
  const resolveToken = (contractId: string, data: Record<string, unknown>): string => {
    const direct = parseOverviewToken(data);
    if (direct) return direct;
    const cached = tokenCache.get(contractId);
    if (cached !== undefined) return cached;
    const row = contractTokenStmt.get(contractId) as { data_json: string } | undefined;
    let resolved = "unknown";
    if (row) {
      try {
        const parsed = JSON.parse(row.data_json) as Record<string, unknown>;
        resolved = parseOverviewToken(parsed) ?? "unknown";
      } catch {
        resolved = "unknown";
      }
    }
    tokenCache.set(contractId, resolved);
    return resolved;
  };

  const eventRows = db.prepare(q.dailyEventsSql).all(...q.dailyEventsParams) as Array<{
    contract_id: string;
    event_type: string;
    timestamp: number;
    data_json: string;
  }>;

  for (const row of eventRows) {
    const idx = Math.floor((row.timestamp - q.windowStartSec) / ADMIN_OVERVIEW_DAY_SECONDS);
    if (idx < 0 || idx >= ADMIN_OVERVIEW_DAYS) continue;
    const bucket = buckets[idx];
    const type = row.event_type.toLowerCase();

    if (OVERVIEW_CREATED_TYPES.has(type)) {
      bucket.jobsCreated += 1;
      continue;
    }

    let data: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(row.data_json);
      if (parsed !== null && typeof parsed === "object") {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      data = null;
    }
    if (!data) continue;

    const amount = parseOverviewAmount(data);
    if (OVERVIEW_FUNDED_TYPES.has(type)) {
      const token = resolveToken(row.contract_id, data);
      bucket.funded.set(token, (bucket.funded.get(token) ?? 0n) + amount);
    } else if (OVERVIEW_RELEASED_TYPES.has(type)) {
      const token = resolveToken(row.contract_id, data);
      bucket.released.set(token, (bucket.released.get(token) ?? 0n) + amount);
    }
  }

  const mapToRecord = (m: Map<string, bigint>): Record<string, string> =>
    Object.fromEntries([...m.entries()].map(([token, total]) => [token, total.toString()]));

  const value: AdminOverview = {
    jobs: {
      open: stateRow?.open ?? 0,
      closed: stateRow?.closed ?? 0,
      disputed: disputeRow?.disputed ?? 0,
    },
    days: buckets.map((b) => ({
      date: b.date,
      jobsCreated: b.jobsCreated,
      funded: mapToRecord(b.funded),
      released: mapToRecord(b.released),
    })),
    updatedAt: new Date(nowMs).toISOString(),
  };

  adminOverviewCache = {
    value,
    cachedAt: nowMs,
    expiresAt: nowMs + ADMIN_OVERVIEW_CACHE_TTL_MS,
  };
  return value;
}

export interface AdminJobSummary {
  contractId: string;
  client: string | null;
  freelancer: string | null;
  arbiter: string | null;
  latestEventType: string;
  latestLedger: number;
  hasOpenDispute: boolean;
}

export interface PaginatedAdminJobs {
  jobs: AdminJobSummary[];
  nextCursor: string | null;
}

export function getAdminJobs(
  options: { status?: "disputed" | "active" | "completed"; cursor?: string; limit?: number } = {},
): PaginatedAdminJobs {
  const db = getDb();
  const limit = Math.max(1, Math.min(100, options.limit ?? 20));
  const cursorRaw = options.cursor ? Number(options.cursor) : NaN;
  const cursorId = Number.isFinite(cursorRaw) && cursorRaw >= 0 ? cursorRaw : null;
  const factoryId = config.factoryContractId ?? null;
  const status = options.status ?? null;
  const terminalList = TERMINAL_JOB_EVENT_TYPES.map((t) => `'${t}'`).join(",");

  const rows = db
    .prepare(
      `WITH latest AS (
         SELECT contract_id, MAX(id) AS latest_id
         FROM events
         GROUP BY contract_id
       ),
       latest_events AS (
         SELECT e.contract_id, e.id AS latest_id, e.event_type, e.ledger_sequence
         FROM events e
         JOIN latest l ON l.contract_id = e.contract_id AND l.latest_id = e.id
       ),
       disputes AS (
         SELECT contract_id,
           MAX(CASE
             WHEN event_type = 'dispute' THEN 1
             ELSE 0 END) AS has_open_dispute
         FROM (
           SELECT contract_id,
             COALESCE(CAST(json_extract(data_json, '$.milestone_index') AS TEXT), '') AS milestone_key,
             event_type,
             ROW_NUMBER() OVER (
               PARTITION BY contract_id, COALESCE(CAST(json_extract(data_json, '$.milestone_index') AS TEXT), '')
               ORDER BY id DESC
             ) AS rn
           FROM events
           WHERE event_type IN ('dispute','resolve','arbsplit','dispescal')
         )
         WHERE rn = 1
         GROUP BY contract_id
       ),
       participants AS (
         SELECT contract_id,
           MAX(CASE WHEN role = 'client' THEN address END) AS client,
           MAX(CASE WHEN role = 'freelancer' THEN address END) AS freelancer,
           MAX(CASE WHEN role = 'arbiter' THEN address END) AS arbiter
         FROM job_participants
         GROUP BY contract_id
       ),
       base AS (
         SELECT le.contract_id, le.latest_id, le.event_type, le.ledger_sequence,
                p.client, p.freelancer, p.arbiter,
                COALESCE(d.has_open_dispute, 0) AS has_open_dispute,
                CASE WHEN le.event_type IN (${terminalList}) THEN 1 ELSE 0 END AS is_completed
         FROM latest_events le
         JOIN monitored_contracts mc ON mc.contract_id = le.contract_id AND mc.active = 1
         LEFT JOIN participants p ON p.contract_id = le.contract_id
         LEFT JOIN disputes d ON d.contract_id = le.contract_id
         WHERE (@factoryId IS NULL OR le.contract_id != @factoryId)
       )
       SELECT contract_id, latest_id, event_type, ledger_sequence, client, freelancer, arbiter, has_open_dispute
       FROM base
       WHERE (@cursorId IS NULL OR latest_id < @cursorId)
         AND (@status IS NULL
              OR (@status = 'disputed' AND has_open_dispute = 1)
              OR (@status = 'completed' AND is_completed = 1)
              OR (@status = 'active' AND has_open_dispute = 0 AND is_completed = 0))
       ORDER BY latest_id DESC
       LIMIT @limit`
    )
    .all({ factoryId, cursorId, status, limit: limit + 1 }) as Array<{
      contract_id: string;
      latest_id: number;
      event_type: string;
      ledger_sequence: number;
      client: string | null;
      freelancer: string | null;
      arbiter: string | null;
      has_open_dispute: number;
    }>;

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? String(pageRows[pageRows.length - 1].latest_id) : null;
  return {
    jobs: pageRows.map((r) => ({
      contractId: r.contract_id,
      client: r.client,
      freelancer: r.freelancer,
      arbiter: r.arbiter,
      latestEventType: r.event_type,
      latestLedger: r.ledger_sequence,
      hasOpenDispute: r.has_open_dispute === 1,
    })),
    nextCursor,
  };
}

export interface IndexerStatusData {
  lastIndexedLedger: number;
  totalEvents: number;
  lastEventAt: string | null;
  eventsByType: Record<string, number>;
  skippedLedgerRange?: SkippedLedgerRange | null;
  /** Events skipped because they could not be decoded (#658). */
  undecodableEvents: number;
}

/**
 * Granular per-subscription delivery filters (#1041). Mirrors the Zod schema
 * in `src/schemas/webhooks.ts`; stored as JSON in `filters_json`.
 */
export interface WebhookSubscriptionFilters {
  milestone_index?: number[];
  party?: string;
}

export interface WebhookSubscription {
  id: number;
  contract_id: string;
  webhook_url: string;
  event_types: string;
  created_at: string;
  /**
   * JSON-serialized granular delivery filters (#1041), or null when the
   * subscription carries no `milestone_index` / `party` filter.
   */
  filters_json: string | null;
  /**
   * Number of consecutive failed deliveries (#701). Reset to 0 after a
   * successful delivery and when the subscription is (re-)created.
   */
  consecutive_failures: number;
  /** Timestamp of the auto-disable, or null while the subscription is live. */
  disabled_at: string | null;
  /** Message of the last failed delivery attempt. */
  last_error: string | null;
}

/**
 * Add a per-contract webhook subscription. Runs INSERT + SELECT inside a
 * single transaction so the returned row always reflects what was just
 * committed, even under concurrent writes.
 *
 * Re-subscribing to a pair that was auto-disabled re-enables it: the failure
 * counter is reset and the disable marker is cleared (#701).
 */
export function addSubscription(
  contractId: string,
  webhookUrl: string,
  eventTypes: string[],
  filters: WebhookSubscriptionFilters | null = null
): WebhookSubscription {
  const db = getDb();
  const filtersJson = filters ? JSON.stringify(filters) : null;

  const addTx = db.transaction(() => {
    const stmt = db.prepare(`
      INSERT OR IGNORE INTO webhook_subscriptions
      (contract_id, webhook_url, event_types, filters_json)
      VALUES (?, ?, ?, ?)
    `);
    stmt.run(contractId, webhookUrl, JSON.stringify(eventTypes), filtersJson);

    // A fresh subscribe re-enables the subscription and clears the failure
    // history (#701). The filters and event types are refreshed to the
    // latest request too (#1136): re-subscribing to narrow or widen the
    // event types is the common reason to send this request again, and the
    // INSERT OR IGNORE above is a no-op for an existing row.
    db.prepare(
      `UPDATE webhook_subscriptions
       SET consecutive_failures = 0,
           disabled_at = NULL,
           last_error = NULL,
           filters_json = ?,
           event_types = ?
       WHERE contract_id = ? AND webhook_url = ?`
    ).run(filtersJson, JSON.stringify(eventTypes), contractId, webhookUrl);

    return db
      .prepare("SELECT * FROM webhook_subscriptions WHERE contract_id = ? AND webhook_url = ?")
      .get(contractId, webhookUrl) as WebhookSubscription;
  });

  try {
    return addTx();
  } catch (err) {
    logger.error("addSubscription failed – transaction rolled back", {
      contractId,
      webhookUrl: redactWebhookUrl(webhookUrl),
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/**
 * Remove a per-contract webhook subscription.
 * Wrapped in a transaction so concurrent writes never leave partial state.
 */
export function removeSubscription(contractId: string, webhookUrl: string): boolean {
  const db = getDb();

  const removeTx = db.transaction(() => {
    db.prepare(
      `DELETE FROM webhook_signing_secrets WHERE subscription_id IN
         (SELECT id FROM webhook_subscriptions WHERE contract_id = ? AND webhook_url = ?)`
    ).run(contractId, webhookUrl);
    const result = db
      .prepare("DELETE FROM webhook_subscriptions WHERE contract_id = ? AND webhook_url = ?")
      .run(contractId, webhookUrl);
    return result.changes > 0;
  });

  try {
    return removeTx();
  } catch (err) {
    logger.error("removeSubscription failed – transaction rolled back", {
      contractId,
      webhookUrl: redactWebhookUrl(webhookUrl),
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/**
 * The signing secret for a subscription, creating one if it has none yet
 * (#1140). `created` tells the caller whether this call generated it, so a
 * new secret can be returned to the subscriber exactly once.
 */
export function ensureSigningSecret(subscriptionId: number): {
  secret: string;
  created: boolean;
} {
  const db = getDb();
  const secret = generateSigningSecret();
  const result = db
    .prepare(
      "INSERT OR IGNORE INTO webhook_signing_secrets (subscription_id, secret) VALUES (?, ?)"
    )
    .run(subscriptionId, secret);
  if (result.changes > 0) return { secret, created: true };
  const existing = db
    .prepare("SELECT secret FROM webhook_signing_secrets WHERE subscription_id = ?")
    .get(subscriptionId) as { secret: string };
  return { secret: existing.secret, created: false };
}

/** Replace a subscription's signing secret and return the new one (#1140). */
export function rotateSigningSecret(subscriptionId: number): string {
  const secret = generateSigningSecret();
  getDb()
    .prepare(
      `INSERT INTO webhook_signing_secrets (subscription_id, secret) VALUES (?, ?)
       ON CONFLICT(subscription_id) DO UPDATE SET secret = excluded.secret,
         created_at = CURRENT_TIMESTAMP`
    )
    .run(subscriptionId, secret);
  return secret;
}

export function getSubscriptionById(id: number): WebhookSubscription | undefined {
  return getDb()
    .prepare("SELECT * FROM webhook_subscriptions WHERE id = ?")
    .get(id) as WebhookSubscription | undefined;
}

/**
 * Count of existing subscriptions for a contract, excluding `excludeWebhookUrl`
 * (#1137). The exclusion lets a re-subscribe of an already-registered URL
 * through the per-contract cap, since `addSubscription` updates that row
 * rather than adding a new one.
 */
export function countSubscriptionsForContract(
  contractId: string,
  excludeWebhookUrl?: string
): number {
  const row = getDb()
    .prepare(
      "SELECT COUNT(*) as count FROM webhook_subscriptions WHERE contract_id = ? AND webhook_url != ?"
    )
    .get(contractId, excludeWebhookUrl ?? "") as { count: number };
  return row.count;
}

export function getSubscriptions(): WebhookSubscription[] {
  const db = getDb();
  return db.prepare("SELECT * FROM webhook_subscriptions").all() as WebhookSubscription[];
}

export interface WebhookSubscriptionListOptions {
  status?: "active" | "disabled" | "all";
  contractId?: string;
  limit?: number;
  beforeId?: number;
}

export interface PaginatedWebhookSubscriptions {
  subscriptions: WebhookSubscription[];
  nextCursor: number | null;
}

export function listWebhookSubscriptions(
  options: WebhookSubscriptionListOptions = {},
): PaginatedWebhookSubscriptions {
  const db = getDb();
  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  const where: string[] = [];
  const params: unknown[] = [];

  if (options.status === "active") {
    where.push("disabled_at IS NULL");
  } else if (options.status === "disabled") {
    where.push("disabled_at IS NOT NULL");
  }

  if (options.contractId) {
    where.push("contract_id = ?");
    params.push(options.contractId);
  }

  if (options.beforeId !== undefined) {
    where.push("id < ?");
    params.push(options.beforeId);
  }

  let sql = "SELECT * FROM webhook_subscriptions";
  if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
  sql += " ORDER BY id DESC LIMIT ?";
  params.push(limit + 1);

  const rows = db.prepare(sql).all(...params) as WebhookSubscription[];
  const hasMore = rows.length > limit;
  const subscriptions = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? subscriptions[subscriptions.length - 1].id : null;
  return { subscriptions, nextCursor };
}

/**
 * Subscriptions that are still enabled. Auto-disabled subscriptions (#701)
 * are skipped by the delivery loop, but they stay visible to admins through
 * `getSubscriptions()` / `getDisabledSubscriptions()`.
 */
export function getActiveSubscriptions(): WebhookSubscription[] {
  const db = getDb();
  return db
    .prepare(
      "SELECT * FROM webhook_subscriptions WHERE disabled_at IS NULL ORDER BY id ASC"
    )
    .all() as WebhookSubscription[];
}

/** Subscriptions that were auto-disabled after repeated delivery failures. */
export function getDisabledSubscriptions(): WebhookSubscription[] {
  const db = getDb();
  return db
    .prepare(
      "SELECT * FROM webhook_subscriptions WHERE disabled_at IS NOT NULL ORDER BY id ASC"
    )
    .all() as WebhookSubscription[];
}

/** Outcome of recording a failed delivery attempt for a subscription. */
export interface SubscriptionFailureState {
  subscriptionId: number;
  /** Consecutive failed deliveries after this attempt. */
  consecutiveFailures: number;
  /** Whether the subscription is now disabled and must be skipped. */
  disabled: boolean;
}

/**
 * Record a failed delivery attempt for a subscription: the consecutive
 * failure counter is incremented and the last error is stored. When the
 * counter reaches `disableAfter`, the subscription is disabled (#701).
 */
export function recordSubscriptionFailure(
  subscriptionId: number,
  error: string | null,
  disableAfter: number
): SubscriptionFailureState {
  const db = getDb();

  const recordTx = db.transaction(() => {
    const row = db
      .prepare(
        "SELECT consecutive_failures FROM webhook_subscriptions WHERE id = ?"
      )
      .get(subscriptionId) as { consecutive_failures: number } | undefined;
    if (!row) {
      return {
        subscriptionId,
        consecutiveFailures: 0,
        disabled: false,
      };
    }

    const consecutiveFailures = (row.consecutive_failures ?? 0) + 1;
    const disabled = consecutiveFailures >= disableAfter;

    db.prepare(
      `UPDATE webhook_subscriptions
       SET consecutive_failures = ?,
           last_error = ?,
           disabled_at = CASE
             WHEN ? = 1 THEN COALESCE(disabled_at, CURRENT_TIMESTAMP)
             ELSE disabled_at
           END
       WHERE id = ?`
    ).run(consecutiveFailures, error, disabled ? 1 : 0, subscriptionId);

    return { subscriptionId, consecutiveFailures, disabled };
  });

  return recordTx();
}

/**
 * Record a successful delivery for a subscription: the consecutive failure
 * counter is reset and the last error is cleared (#701).
 */
export function recordSubscriptionSuccess(subscriptionId: number): void {
  const db = getDb();
  db.prepare(
    `UPDATE webhook_subscriptions
     SET consecutive_failures = 0,
         last_error = NULL
     WHERE id = ?`
  ).run(subscriptionId);
}

export function getSubscriptionsForContract(contractId: string): WebhookSubscription[] {
  const db = getDb();
  return db
    .prepare("SELECT * FROM webhook_subscriptions WHERE contract_id = ?")
    .all(contractId) as WebhookSubscription[];
}

// ---------------------------------------------------------------------------
// Per-contract email subscriptions (#1044)
// ---------------------------------------------------------------------------

/** A double-opt-in email subscription row. `confirmed === 1` means active. */
export interface EmailSubscription {
  id: number;
  contract_id: string;
  email: string;
  /** JSON array of public notification labels, or ["*"]. */
  event_types: string;
  confirmed: number;
  confirmation_token: string;
  unsubscribe_token: string;
  created_at: string;
  confirmed_at: string | null;
  unsubscribed_at: string | null;
}

/** 256 bits of entropy, hex-encoded — the confirmation / unsubscribe tokens. */
function newEmailToken(): string {
  return randomBytes(32).toString("hex");
}

/**
 * Create or refresh a *pending* email subscription for a (contract, email)
 * pair. Re-subscribing resets the row to unconfirmed and issues fresh tokens,
 * so an old (possibly leaked) confirmation link cannot confirm a new request.
 */
export function upsertEmailSubscription(
  contractId: string,
  email: string,
  eventTypes: string[],
): EmailSubscription {
  const db = getDb();
  const eventTypesJson = JSON.stringify(eventTypes);
  const confirmationToken = newEmailToken();
  const unsubscribeToken = newEmailToken();

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO email_subscriptions
         (contract_id, email, event_types, confirmed, confirmation_token, unsubscribe_token)
       VALUES (?, ?, ?, 0, ?, ?)
       ON CONFLICT(contract_id, email) DO UPDATE SET
         event_types = excluded.event_types,
         confirmed = 0,
         confirmation_token = excluded.confirmation_token,
         unsubscribe_token = excluded.unsubscribe_token,
         confirmed_at = NULL,
         unsubscribed_at = NULL`,
    ).run(contractId, email, eventTypesJson, confirmationToken, unsubscribeToken);

    return db
      .prepare("SELECT * FROM email_subscriptions WHERE contract_id = ? AND email = ?")
      .get(contractId, email) as EmailSubscription;
  });

  return tx();
}

export function getEmailSubscriptionByConfirmationToken(
  token: string,
): EmailSubscription | undefined {
  return getDb()
    .prepare("SELECT * FROM email_subscriptions WHERE confirmation_token = ?")
    .get(token) as EmailSubscription | undefined;
}

/**
 * Confirm a pending subscription. Returns the now-active row, or undefined
 * when the token matches nothing. Idempotent: confirming twice is a no-op.
 */
export function confirmEmailSubscription(
  token: string,
): EmailSubscription | undefined {
  const db = getDb();

  const tx = db.transaction(() => {
    const row = db
      .prepare("SELECT * FROM email_subscriptions WHERE confirmation_token = ?")
      .get(token) as EmailSubscription | undefined;
    if (!row) return undefined;

    db.prepare(
      `UPDATE email_subscriptions
         SET confirmed = 1,
             confirmed_at = COALESCE(confirmed_at, CURRENT_TIMESTAMP)
       WHERE id = ?`,
    ).run(row.id);

    return db
      .prepare("SELECT * FROM email_subscriptions WHERE id = ?")
      .get(row.id) as EmailSubscription;
  });

  return tx();
}

/** Read-only lookup by unsubscribe token, for rendering a confirm-before-acting page. */
export function getEmailSubscriptionByUnsubscribeToken(
  token: string,
): EmailSubscription | undefined {
  return getDb()
    .prepare("SELECT * FROM email_subscriptions WHERE unsubscribe_token = ?")
    .get(token) as EmailSubscription | undefined;
}

/** One-click unsubscribe: delete the row matching the token. */
export function removeEmailSubscriptionByUnsubscribeToken(token: string): boolean {
  const result = getDb()
    .prepare("DELETE FROM email_subscriptions WHERE unsubscribe_token = ?")
    .run(token);
  return result.changes > 0;
}

/** Active + pending subscriptions held by one email address (cap enforcement). */
export function countEmailSubscriptionsForEmail(email: string): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) as count FROM email_subscriptions WHERE email = ?")
    .get(email) as { count: number };
  return row.count;
}

/** True when this (contract, email) pair already has a row, confirmed or not. */
export function hasEmailSubscription(contractId: string, email: string): boolean {
  return (
    getDb()
      .prepare(
        "SELECT 1 FROM email_subscriptions WHERE contract_id = ? AND email = ?",
      )
      .get(contractId, email) !== undefined
  );
}

/** Confirmed subscriptions for a single contract. */
export function getConfirmedEmailSubscriptionsForContract(
  contractId: string,
): EmailSubscription[] {
  return getDb()
    .prepare(
      "SELECT * FROM email_subscriptions WHERE contract_id = ? AND confirmed = 1",
    )
    .all(contractId) as EmailSubscription[];
}

/** Every confirmed subscription, across all contracts (delivery loop source). */
export function getConfirmedEmailSubscriptions(): EmailSubscription[] {
  return getDb()
    .prepare("SELECT * FROM email_subscriptions WHERE confirmed = 1")
    .all() as EmailSubscription[];
}

export function getIndexerStatusData(): IndexerStatusData {
  const db = getDb();
  const lastIndexedLedger = getLastIndexedLedger();

  const totalRow = db
    .prepare("SELECT COUNT(*) as count FROM events")
    .get() as { count: number };

  const lastEventRow = db
    .prepare("SELECT MAX(created_at) as last_at FROM events")
    .get() as { last_at: string | null };

  const typeRows = db
    .prepare(
      "SELECT event_type, COUNT(*) as count FROM events GROUP BY event_type"
    )
    .all() as Array<{ event_type: string; count: number }>;

  const eventsByType: Record<string, number> = {};
  for (const row of typeRows) {
    eventsByType[row.event_type] = row.count;
  }

  return {
    lastIndexedLedger,
    totalEvents: totalRow.count,
    lastEventAt: lastEventRow.last_at,
    eventsByType,
    skippedLedgerRange: getSkippedLedgerRange(),
    undecodableEvents: countUndecodableEvents(),
  };
}

export interface UndecodableEventRecord {
  eventId: string | null;
  ledgerSequence: number | null;
  contractId: string | null;
  topicXdr: string | null;
  valueXdr: string | null;
  errorMessage: string;
}

/** Store the raw form of an event that could not be decoded (#658). */
export function recordUndecodableEvent(record: UndecodableEventRecord): void {
  getDb()
    .prepare(
      `INSERT INTO undecodable_events
         (event_id, ledger_sequence, contract_id, topic_xdr, value_xdr, error_message)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      record.eventId,
      record.ledgerSequence,
      record.contractId,
      record.topicXdr,
      record.valueXdr,
      record.errorMessage,
    );
}

/** Number of events skipped because they could not be decoded. */
export function countUndecodableEvents(): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) as count FROM undecodable_events")
    .get() as { count: number };

  return row.count;
}

/** A stored raw event, including the row id needed to delete it after a retry. */
export interface UndecodableStoredEvent extends UndecodableEventRecord {
  id: number;
  createdAt: string;
}

/** Read stored undecodable rows so a decoder fix can be retried (#933). */
export function getUndecodableEvents(limit: number = 1000): UndecodableStoredEvent[] {
  const safeLimit = Math.max(1, Math.min(10000, limit));
  const rows = getDb()
    .prepare(
      `SELECT id, event_id, ledger_sequence, contract_id, topic_xdr, value_xdr,
              error_message, created_at
       FROM undecodable_events
       ORDER BY id ASC
       LIMIT ?`
    )
    .all(safeLimit) as Array<{
      id: number;
      event_id: string | null;
      ledger_sequence: number | null;
      contract_id: string | null;
      topic_xdr: string | null;
      value_xdr: string | null;
      error_message: string;
      created_at: string;
    }>;

  return rows.map((row) => ({
    id: row.id,
    eventId: row.event_id,
    ledgerSequence: row.ledger_sequence,
    contractId: row.contract_id,
    topicXdr: row.topic_xdr,
    valueXdr: row.value_xdr,
    errorMessage: row.error_message,
    createdAt: row.created_at,
  }));
}

/** Remove a stored undecodable row once it has been recovered (#933). */
export function deleteUndecodableEvent(id: number): void {
  getDb().prepare("DELETE FROM undecodable_events WHERE id = ?").run(id);
}

// ---------------------------------------------------------------------------
// Dynamic historical sync ranges for custom event imports (#263)
// ---------------------------------------------------------------------------
// Lets callers (backfill scripts, admin tooling, tests) hand sqlite_schema_manager
// an arbitrary, explicit start/end ledger range for a one-off historical import,
// with the range validated up front and the live `last_ledger_sequence` pointer
// left untouched unless the caller explicitly opts in to advancing it.

export class HistoricalRangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HistoricalRangeError";
  }
}

export interface HistoricalLedgerRange {
  startLedger: number;
  endLedger: number;
}

function isValidLedgerValue(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isInteger(value) && value >= 1
  );
}

/**
 * Validate an inclusive [startLedger, endLedger] range for a custom
 * historical import. Throws HistoricalRangeError for non-integers, values
 * below 1, or start > end.
 */
export function validateHistoricalRange(
  startLedger: unknown,
  endLedger: unknown,
): HistoricalLedgerRange {
  if (!isValidLedgerValue(startLedger)) {
    throw new HistoricalRangeError(
      `start ledger must be a positive integer, received ${String(startLedger)}`,
    );
  }
  if (!isValidLedgerValue(endLedger)) {
    throw new HistoricalRangeError(
      `end ledger must be a positive integer, received ${String(endLedger)}`,
    );
  }
  if (startLedger > endLedger) {
    throw new HistoricalRangeError(
      `start ledger must not exceed end ledger (start=${startLedger}, end=${endLedger})`,
    );
  }
  return { startLedger, endLedger };
}

export interface InsertHistoricalEventBatchOptions {
  /** Advance indexer_state.last_ledger_sequence to endLedger once the import commits. */
  advanceLivePointer?: boolean;
}

export interface InsertHistoricalEventBatchResult {
  inserted: number;
  range: HistoricalLedgerRange;
}

/**
 * Atomically insert a batch of events for a custom historical range.
 *
 * Unlike insertEventBatch (used by the live poller), this never advances the
 * live ledger pointer unless advanceLivePointer is explicitly requested, and
 * it rejects any event whose ledger_sequence falls outside the declared
 * range so a mistyped range can't silently import the wrong window.
 */
export function insertHistoricalEventBatch(
  events: EventRow[],
  range: { startLedger: unknown; endLedger: unknown },
  options: InsertHistoricalEventBatchOptions = {},
): InsertHistoricalEventBatchResult {
  const validRange = validateHistoricalRange(range.startLedger, range.endLedger);

  for (const ev of events) {
    if (
      ev.ledgerSequence < validRange.startLedger ||
      ev.ledgerSequence > validRange.endLedger
    ) {
      throw new HistoricalRangeError(
        `event ledger_sequence ${ev.ledgerSequence} is outside the declared range ` +
          `[${validRange.startLedger}, ${validRange.endLedger}]`,
      );
    }
  }

  const db = getDb();
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO events
    (contract_id, event_type, ledger_sequence, timestamp, data_json, event_id, tx_hash, topics_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const importTransaction = db.transaction(() => {
    let inserted = 0;
    const statsContracts = new Set<string>();
    for (const ev of events) {
      const result = insertStmt.run(
        ev.contractId,
        ev.eventType,
        ev.ledgerSequence,
        ev.timestamp,
        ev.dataJson,
        eventDedupeId(ev),
        ev.txHash ?? null,
        ev.topicsJson ?? null,
      );
      if (result.changes > 0) {
        inserted += 1;
        recordJobParticipants(db, ev.contractId, ev.eventType, ev.dataJson);
        updateJobSummaryOnEvent(db, ev.contractId, ev.eventType, ev.dataJson);
        if (affectsPlatformStats(ev.eventType)) statsContracts.add(ev.contractId);
      }
    }

    refreshPlatformStats(db, statsContracts);

    if (options.advanceLivePointer) {
      const current = getLastIndexedLedger();
      if (validRange.endLedger > current) {
        db.prepare(
          "UPDATE indexer_state SET value = ? WHERE key = 'last_ledger_sequence'",
        ).run(validRange.endLedger.toString());
      }
    }

    return inserted;
  });

  const inserted = importTransaction();

  const affectedAddresses = extractAddressesFromEvents(events);
  if (affectedAddresses.length > 0) {
    invalidateJobsByWalletCache(affectedAddresses);
  }

  logger.info("sqlite_schema_manager historical range imported", {
    startLedger: validRange.startLedger,
    endLedger: validRange.endLedger,
    inserted,
    advanceLivePointer: options.advanceLivePointer ?? false,
  });

  return { inserted, range: validRange };
}

export interface HistoricalEventCounts {
  totalEvents: number;
  eventsByType: Record<string, number>;
}

/**
 * Assert-friendly summary of how many events are indexed for a given ledger
 * range, broken down by event type. Used to validate that a custom
 * historical import indexed the expected block event counts.
 */
export function getHistoricalEventCounts(
  startLedger: unknown,
  endLedger: unknown,
): HistoricalEventCounts {
  const validRange = validateHistoricalRange(startLedger, endLedger);
  const db = getDb();

  const totalRow = db
    .prepare(
      `SELECT COUNT(*) as count FROM events
       WHERE ledger_sequence >= ? AND ledger_sequence <= ?`,
    )
    .get(validRange.startLedger, validRange.endLedger) as { count: number };

  const typeRows = db
    .prepare(
      `SELECT event_type, COUNT(*) as count FROM events
       WHERE ledger_sequence >= ? AND ledger_sequence <= ?
       GROUP BY event_type`,
    )
    .all(validRange.startLedger, validRange.endLedger) as Array<{
    event_type: string;
    count: number;
  }>;

  const eventsByType: Record<string, number> = {};
  for (const row of typeRows) {
    eventsByType[row.event_type] = row.count;
  }

  return { totalEvents: totalRow.count, eventsByType };
}

export interface JobDraftRecord {
  id: string;
  creatorAddress: string;
  payload: unknown;
  createdAt: string;
  expiresAt: string | null;
}

/**
 * Persist an off-chain job draft payload into job_drafts.
 */
export function saveJobDraft(
  id: string,
  creatorAddress: string,
  payload: unknown,
  expiresInDays: number = 30
): void {
  const db = getDb();
  const payloadJson = JSON.stringify(payload);
  const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000).toISOString();

  db.prepare(`
    INSERT INTO job_drafts (id, creator_address, payload_json, expires_at)
    VALUES (?, ?, ?, ?)
  `).run(id, creatorAddress, payloadJson, expiresAt);
}

/**
 * Fetch a job draft by its ID. Returns null if not found or expired.
 */
export function getJobDraftById(id: string): JobDraftRecord | null {
  const db = getDb();
  const row = db.prepare(`
    SELECT id, creator_address, payload_json, created_at, expires_at
    FROM job_drafts
    WHERE id = ?
  `).get(id) as {
    id: string;
    creator_address: string;
    payload_json: string;
    created_at: string;
    expires_at: string | null;
  } | undefined;

  if (!row) return null;

  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
    return null;
  }

  try {
    const payload = JSON.parse(row.payload_json);
    return {
      id: row.id,
      creatorAddress: row.creator_address,
      payload,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Sync-ranges helpers (ported from duplicate-prevention.ts, Issue 4)
// ---------------------------------------------------------------------------
// These lightweight query helpers were previously isolated in the now-removed
// duplicate-prevention module. The live write path has always gone through
// insertEventBatch / INSERT OR IGNORE in this file; these helpers are read-
// only query utilities and index metadata that several tests depend on.

/** Index names used by sync_ranges lookups – validated via EXPLAIN QUERY PLAN. */
export const SYNC_RANGES_INDEXES = {
  ledgers: "idx_sync_ranges_ledgers",
} as const;

/** Create the sync_ranges tracking table if it doesn't exist. */
export function initializeSyncRangesTable(): void {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_ranges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      start_ledger INTEGER NOT NULL,
      end_ledger INTEGER NOT NULL,
      event_count INTEGER NOT NULL DEFAULT 0,
      duplicate_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'completed',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(start_ledger, end_ledger)
    );

    CREATE INDEX IF NOT EXISTS ${SYNC_RANGES_INDEXES.ledgers}
      ON sync_ranges (start_ledger, end_ledger);
  `);
}

/**
 * Check if a ledger sequence falls within any already-synced range.
 */
export function isLedgerSynced(ledgerSequence: number): boolean {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT 1 FROM sync_ranges
       WHERE start_ledger <= ? AND end_ledger >= ?
       LIMIT 1`,
    )
    .get(ledgerSequence, ledgerSequence);
  return row !== undefined;
}

export interface SyncedRange {
  id: number;
  startLedger: number;
  endLedger: number;
  eventCount: number;
  duplicateCount: number;
  createdAt: string;
}

/**
 * Get all completed sync ranges, ordered by start ledger.
 */
export function getSyncedRanges(): SyncedRange[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, start_ledger, end_ledger, event_count, duplicate_count, created_at
       FROM sync_ranges
       WHERE status = 'completed'
       ORDER BY start_ledger ASC`,
    )
    .all() as Array<{
    id: number;
    start_ledger: number;
    end_ledger: number;
    event_count: number;
    duplicate_count: number;
    created_at: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    startLedger: r.start_ledger,
    endLedger: r.end_ledger,
    eventCount: r.event_count,
    duplicateCount: r.duplicate_count,
    createdAt: r.created_at,
  }));
}

/**
 * Count events within a given ledger range.
 */
export function countEventsInRange(
  startLedger: number,
  endLedger: number,
): number {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT COUNT(*) as cnt FROM events
       WHERE ledger_sequence >= ? AND ledger_sequence <= ?`,
    )
    .get(startLedger, endLedger) as { cnt: number };
  return row.cnt;
}

export interface DuplicateCheckResult {
  duplicatesFound: number;
  newEventsInserted: number;
  totalProcessed: number;
}

export interface DuplicatePreventionEventInput {
  contractId: string;
  eventType: string;
  ledgerSequence: number;
  timestamp: number;
  dataJson: string;
}

export interface SyncRange {
  startLedger: number;
  endLedger: number;
}

/**
 * Insert events with deduplication into the events table, recording a
 * sync_ranges metadata row atomically. Uses INSERT OR IGNORE against the
 * UNIQUE(contract_id, ledger_sequence, event_type) constraint.
 *
 * The live write path for the poller is insertEventBatch; this variant is
 * used by historical backfills and tests that need sync_range tracking.
 */
export function insertEventsWithDedup(
  events: DuplicatePreventionEventInput[],
  syncRange: SyncRange,
): DuplicateCheckResult {
  const db = getDb();
  let duplicatesFound = 0;
  let newEventsInserted = 0;

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO events
    (contract_id, event_type, ledger_sequence, timestamp, data_json, topics_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const write = db.transaction(() => {
    const statsContracts = new Set<string>();
    for (const ev of events) {
      const result = insertStmt.run(
        ev.contractId,
        ev.eventType,
        ev.ledgerSequence,
        ev.timestamp,
        ev.dataJson,
        null,
      );
      if (result.changes > 0) {
        newEventsInserted++;
        recordJobParticipants(db, ev.contractId, ev.eventType, ev.dataJson);
        updateJobSummaryOnEvent(db, ev.contractId, ev.eventType, ev.dataJson);
        if (affectsPlatformStats(ev.eventType)) statsContracts.add(ev.contractId);
      } else {
        duplicatesFound++;
      }
    }

    refreshPlatformStats(db, statsContracts);

    initializeSyncRangesTable();

    db.prepare(
      `INSERT OR IGNORE INTO sync_ranges (start_ledger, end_ledger, event_count, duplicate_count)
       VALUES (?, ?, ?, ?)`,
    ).run(
      syncRange.startLedger,
      syncRange.endLedger,
      newEventsInserted,
      duplicatesFound,
    );
  });

  write();

  return {
    duplicatesFound,
    newEventsInserted,
    totalProcessed: events.length,
  };
}

/**
 * Delete event data for a specific ledger range (useful for re-sync).
 * Wrapped in a transaction so both events and sync_ranges deletes are atomic.
 */
export function deleteEventsInRange(
  startLedger: number,
  endLedger: number,
): number {
  const db = getDb();
  const tx = db.transaction(() => {
    const deleted = deleteEventsWithStats(
      db,
      "ledger_sequence >= ? AND ledger_sequence <= ?",
      [startLedger, endLedger],
    );

    const hasSyncRanges = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sync_ranges'")
      .get();
    if (hasSyncRanges) {
      db.prepare(
        `DELETE FROM sync_ranges
         WHERE start_ledger >= ? AND end_ledger <= ?`,
      ).run(startLedger, endLedger);
    }

    return deleted;
  });
  return tx();
}

// ---------------------------------------------------------------------------
// Admin API action audit logging (#928)
// ---------------------------------------------------------------------------

export interface AdminAuditLogRow {
  id: number;
  at: string;
  key_index: number;
  request_id: string | null;
  method: string;
  path: string;
  action: string;
  target: string | null;
  params_json: string | null;
  status: number;
}

export interface RecordAdminAuditLogParams {
  key_index: number;
  request_id?: string | null;
  method: string;
  path: string;
  action: string;
  target?: string | null;
  params?: unknown;
  status: number;
}

function redactAuditValue(key: string, value: unknown): unknown {
  const lowerKey = key.toLowerCase();
  if (
    lowerKey.includes("secret") ||
    lowerKey.includes("key") ||
    lowerKey.includes("password") ||
    lowerKey.includes("token") ||
    lowerKey.includes("auth")
  ) {
    return "[REDACTED]";
  }
  if (lowerKey.includes("webhook") || lowerKey.includes("url")) {
    if (typeof value === "string") {
      try {
        const u = new URL(value);
        return `${u.protocol}//${u.host}/***`;
      } catch {
        return "[REDACTED_URL]";
      }
    }
    return "[REDACTED_URL]";
  }
  if (value && typeof value === "object") {
    if (Array.isArray(value)) {
      return value.map((v) => redactAuditValue(key, v));
    }
    return redactAuditParams(value as Record<string, unknown>);
  }
  return value;
}

export function redactAuditParams(params: unknown): unknown {
  if (!params || typeof params !== "object") return params;
  if (Array.isArray(params)) {
    return params.map((item) => redactAuditParams(item));
  }
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
    result[key] = redactAuditValue(key, value);
  }
  return result;
}

export function recordAdminAuditLog(
  entry: RecordAdminAuditLogParams,
  database?: Database.Database,
): AdminAuditLogRow {
  const db = database || getDb();
  const redactedParams = entry.params !== undefined && entry.params !== null
    ? redactAuditParams(entry.params)
    : null;
  const paramsJson = redactedParams !== null ? JSON.stringify(redactedParams) : null;

  const stmt = db.prepare(`
    INSERT INTO admin_audit_log (key_index, request_id, method, path, action, target, params_json, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const info = stmt.run(
    entry.key_index,
    entry.request_id ?? null,
    entry.method,
    entry.path,
    entry.action,
    entry.target ?? null,
    paramsJson,
    entry.status,
  );

  return db
    .prepare("SELECT * FROM admin_audit_log WHERE id = ?")
    .get(info.lastInsertRowid) as AdminAuditLogRow;
}

export interface AdminAuditLogQuery {
  limit?: number;
  before?: string | number;
  action?: string;
  target?: string;
  key_index?: number;
  status?: number;
  since?: string;
  until?: string;
}

export interface PaginatedAdminAuditLogs {
  entries: AdminAuditLogRow[];
  nextCursor: number | null;
}

export function listAdminAuditLogs(
  options: AdminAuditLogQuery = {},
  database?: Database.Database,
): PaginatedAdminAuditLogs {
  const db = database || getDb();
  const limit = Math.max(1, Math.min(100, options.limit ?? 50));
  const where: string[] = [];
  const params: unknown[] = [];

  if (options.before !== undefined && options.before !== null && String(options.before).trim() !== "") {
    const raw = String(options.before).trim();
    if (/^\d+$/.test(raw)) {
      where.push("id < ?");
      params.push(parseInt(raw, 10));
    } else {
      where.push("at < ?");
      params.push(raw);
    }
  }
  if (options.action) {
    where.push("action = ?");
    params.push(options.action);
  }
  if (options.target) {
    where.push("target = ?");
    params.push(options.target);
  }
  if (options.key_index !== undefined && Number.isInteger(options.key_index)) {
    where.push("key_index = ?");
    params.push(options.key_index);
  }
  if (options.status !== undefined && Number.isInteger(options.status)) {
    where.push("status = ?");
    params.push(options.status);
  }
  if (options.since) {
    where.push("at >= ?");
    params.push(options.since);
  }
  if (options.until) {
    where.push("at <= ?");
    params.push(options.until);
  }

  let sql = "SELECT * FROM admin_audit_log";
  if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
  sql += " ORDER BY id DESC LIMIT ?";
  params.push(limit + 1);

  const rows = db.prepare(sql).all(...params) as AdminAuditLogRow[];
  const hasMore = rows.length > limit;
  const entries = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? entries[entries.length - 1].id : null;
  return { entries, nextCursor };
}

export function getAdminAuditLogs(
  options: { limit?: number; before?: string | number } = {},
  database?: Database.Database,
): AdminAuditLogRow[] {
  return listAdminAuditLogs(options, database).entries;
}

/**
 * Prune audit log entries older than one year in the maintenance process (#928).
 */
export function pruneOldAuditLogs(database?: Database.Database): number {
  const db = database || getDb();
  const result = db
    .prepare("DELETE FROM admin_audit_log WHERE at < datetime('now', '-1 year')")
    .run();
  return result.changes;
}

// ---------------------------------------------------------------------------
// Deliverable storage (#1152)
// ---------------------------------------------------------------------------

export interface StoredDeliverable {
  contract_id: string;
  milestone_index: number;
  hash: string;
  link: string | null;
  note: string | null;
  file_base64: string | null;
  file_type: string | null;
  file_name: string | null;
  created_at: number;
  updated_at: number;
}

function ensureDeliverablesTable(): void {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS deliverables (
      contract_id TEXT NOT NULL,
      milestone_index INTEGER NOT NULL,
      hash TEXT NOT NULL,
      link TEXT,
      note TEXT,
      file_base64 TEXT,
      file_type TEXT,
      file_name TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (contract_id, milestone_index, hash)
    )
  `);
}

export function saveDeliverable(input: {
  contractId: string;
  milestoneIndex: number;
  hash: string;
  link?: string | null;
  note?: string | null;
  fileBase64?: string | null;
  fileType?: string | null;
  fileName?: string | null;
}): StoredDeliverable {
  ensureDeliverablesTable();
  const now = Math.floor(Date.now() / 1000);
  getDb()
    .prepare(
      `INSERT INTO deliverables (
        contract_id, milestone_index, hash, link, note, file_base64, file_type, file_name, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(contract_id, milestone_index, hash) DO UPDATE SET
        link = excluded.link,
        note = excluded.note,
        file_base64 = excluded.file_base64,
        file_type = excluded.file_type,
        file_name = excluded.file_name,
        updated_at = excluded.updated_at`
    )
    .run(
      input.contractId,
      input.milestoneIndex,
      input.hash,
      input.link ?? null,
      input.note ?? null,
      input.fileBase64 ?? null,
      input.fileType ?? null,
      input.fileName ?? null,
      now,
      now,
    );

  return getDeliverable(input.contractId, input.milestoneIndex, input.hash)!;
}

function getDeliverable(
  contractId: string,
  milestoneIndex: number,
  hash: string,
): StoredDeliverable | null {
  ensureDeliverablesTable();
  const row = getDb()
    .prepare(
      `SELECT contract_id, milestone_index, hash, link, note, file_base64, file_type, file_name, created_at, updated_at
       FROM deliverables WHERE contract_id = ? AND milestone_index = ? AND hash = ?`
    )
    .get(contractId, milestoneIndex, hash) as StoredDeliverable | undefined;
  return row ?? null;
}

export function getLatestDeliverable(
  contractId: string,
  milestoneIndex: number,
): StoredDeliverable | null {
  ensureDeliverablesTable();
  const row = getDb()
    .prepare(
      `SELECT contract_id, milestone_index, hash, link, note, file_base64, file_type, file_name, created_at, updated_at
       FROM deliverables WHERE contract_id = ? AND milestone_index = ?
       ORDER BY updated_at DESC LIMIT 1`
    )
    .get(contractId, milestoneIndex) as StoredDeliverable | undefined;
  return row ?? null;
}
