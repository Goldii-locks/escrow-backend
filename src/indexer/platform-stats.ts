import type Database from "better-sqlite3";

// ---------------------------------------------------------------------------
// Platform statistics (#960, #1085)
// ---------------------------------------------------------------------------
// `platform_stats` holds each contract's contribution to the platform totals.
// Every write that inserts or deletes events calls `refreshPlatformStats` for
// the contracts it touched, inside the same transaction, so reading the totals
// never parses `events`.
//
// Contributions are recomputed per contract rather than incremented: an event
// without a token takes it from the contract's init event, which a backfill may
// index later, and whether a dispute is open depends on several events.

export interface PlatformTotals {
  escrows: number;
  funded: Record<string, string>;
  released: Record<string, string>;
  openDisputes: number;
}

const FUNDED_TYPES = new Set(["fund", "msfund"]);
const RELEASED_TYPES = new Set(["approve", "claim"]);
const RESOLVED_TYPES = new Set(["resolve", "arbsplit", "dispescal"]);
/** Events that can name the contract's token. */
const TOKEN_TYPES = new Set(["init", ...FUNDED_TYPES]);

/** Event types with a payload the stats depend on. */
const PAYLOAD_TYPES = [...TOKEN_TYPES, ...RELEASED_TYPES, "dispute", ...RESOLVED_TYPES];
const STATS_TYPES = new Set(["created", ...PAYLOAD_TYPES]);

const sqlList = (types: Iterable<string>): string =>
  [...types].map((type) => `'${type}'`).join(", ");

export const PLATFORM_STATS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS platform_stats (
    contract_id TEXT NOT NULL,
    metric TEXT NOT NULL,
    token TEXT NOT NULL DEFAULT '',
    -- Decimal string: i128 amounts do not fit SQLite's 64-bit integers.
    total TEXT NOT NULL,
    PRIMARY KEY (contract_id, metric, token)
  );
`;

/** True when inserting or deleting an event of this type can change the stats. */
export function affectsPlatformStats(eventType: string): boolean {
  return STATS_TYPES.has(eventType);
}

function hasTable(database: Database.Database, name: string): boolean {
  return (
    database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== undefined
  );
}

function parsePayload(dataJson: string): Record<string, unknown> | null {
  try {
    const data: unknown = JSON.parse(dataJson);
    return data !== null && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function tokenOf(data: Record<string, unknown> | undefined): string | null {
  const token = data?.token;
  return typeof token === "string" && token.length > 0 ? token : null;
}

function extractEventAmount(data: Record<string, unknown>): bigint {
  for (const key of ["amount", "total_amount", "amount_released", "value"]) {
    const v = data[key];
    if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return BigInt(v.trim());
    if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  }
  return 0n;
}

/**
 * Recompute the stored stats of the given contracts from their own events.
 * Call it in the transaction that changed those events.
 */
export function refreshPlatformStats(
  database: Database.Database,
  contractIds: Iterable<string>,
): void {
  const ids = new Set(contractIds);
  // Maintenance helpers also run on databases that were never migrated.
  if (ids.size === 0 || !hasTable(database, "platform_stats")) return;

  const countCreated = database.prepare(
    "SELECT COUNT(*) AS cnt FROM events WHERE contract_id = ? AND event_type = 'created'",
  );
  const selectEvents = database.prepare(
    `SELECT id, event_type, data_json FROM events
     WHERE contract_id = ? AND event_type IN (${sqlList(PAYLOAD_TYPES)})
     ORDER BY ledger_sequence ASC, id ASC`,
  );
  const clear = database.prepare("DELETE FROM platform_stats WHERE contract_id = ?");
  const insert = database.prepare(
    "INSERT INTO platform_stats (contract_id, metric, token, total) VALUES (?, ?, ?, ?)",
  );

  for (const contractId of ids) {
    const events = (
      selectEvents.all(contractId) as { id: number; event_type: string; data_json: string }[]
    ).map((row) => ({ id: row.id, type: row.event_type, data: parsePayload(row.data_json) }));

    const contractToken =
      tokenOf(
        events.find(({ type, data }) => TOKEN_TYPES.has(type) && data?.token != null)?.data ??
          undefined,
      ) ?? "unknown";

    const amounts = { funded: new Map<string, bigint>(), released: new Map<string, bigint>() };
    /** Milestone -> id of its latest dispute and latest resolution. */
    const disputes = new Map<string, { opened: number; resolved: number }>();

    for (const { id, type, data } of events) {
      if (!data) continue;
      const metric = FUNDED_TYPES.has(type)
        ? "funded"
        : RELEASED_TYPES.has(type)
          ? "released"
          : null;
      if (metric) {
        const token = tokenOf(data) ?? contractToken;
        amounts[metric].set(token, (amounts[metric].get(token) ?? 0n) + extractEventAmount(data));
      } else if (type === "dispute" || RESOLVED_TYPES.has(type)) {
        const milestone = String(data.milestone_index ?? "");
        const mark = disputes.get(milestone) ?? { opened: 0, resolved: 0 };
        const side = type === "dispute" ? "opened" : "resolved";
        mark[side] = Math.max(mark[side], id);
        disputes.set(milestone, mark);
      }
    }

    clear.run(contractId);
    const created = (countCreated.get(contractId) as { cnt: number }).cnt;
    if (created > 0) insert.run(contractId, "escrows", "", String(created));
    const open = [...disputes.values()].filter((mark) => mark.opened > mark.resolved).length;
    if (open > 0) insert.run(contractId, "open_disputes", "", String(open));
    for (const [metric, totals] of Object.entries(amounts)) {
      for (const [token, total] of totals) {
        insert.run(contractId, metric, token, total.toString());
      }
    }
  }
}

/** Rebuild `platform_stats` from scratch; used by the migration that adds it. */
export function rebuildPlatformStats(database: Database.Database): void {
  database.exec("DELETE FROM platform_stats");
  if (!hasTable(database, "events")) return;
  const rows = database
    .prepare(`SELECT DISTINCT contract_id FROM events WHERE event_type IN (${sqlList(STATS_TYPES)})`)
    .all() as { contract_id: string }[];
  refreshPlatformStats(database, rows.map((row) => row.contract_id));
}

/**
 * Run `DELETE FROM events WHERE <where>` and refresh the stats of the contracts
 * it touched. `where` is a constant SQL fragment, never user input. Call it in
 * a transaction. Returns the number of deleted events.
 */
export function deleteEventsWithStats(
  database: Database.Database,
  where: string,
  params: (string | number)[],
): number {
  const affected = hasTable(database, "platform_stats")
    ? (database
        .prepare(
          `SELECT DISTINCT contract_id FROM events
           WHERE event_type IN (${sqlList(STATS_TYPES)}) AND (${where})`,
        )
        .all(...params) as { contract_id: string }[])
    : [];
  const { changes } = database.prepare(`DELETE FROM events WHERE ${where}`).run(...params);
  refreshPlatformStats(database, affected.map((row) => row.contract_id));
  return changes;
}

/** Platform totals from the maintained `platform_stats` rows. */
export function readPlatformTotals(database: Database.Database): PlatformTotals {
  const rows = database
    .prepare("SELECT metric, token, total FROM platform_stats")
    .all() as { metric: string; token: string; total: string }[];

  const sum = (metric: string): Map<string, bigint> => {
    const totals = new Map<string, bigint>();
    for (const row of rows) {
      if (row.metric !== metric) continue;
      totals.set(row.token, (totals.get(row.token) ?? 0n) + BigInt(row.total));
    }
    return totals;
  };
  const byToken = (metric: string): Record<string, string> =>
    Object.fromEntries([...sum(metric)].map(([token, total]) => [token, total.toString()]));

  return {
    escrows: Number(sum("escrows").get("") ?? 0n),
    funded: byToken("funded"),
    released: byToken("released"),
    openDisputes: Number(sum("open_disputes").get("") ?? 0n),
  };
}

/**
 * Reference implementation: the same totals from a full scan of `events`.
 * Not used to serve requests; tests compare `platform_stats` against it.
 */
export function scanPlatformTotals(database: Database.Database): PlatformTotals {
  const contractTokenStmt = database.prepare(
    `SELECT data_json FROM events
     WHERE contract_id = ? AND event_type IN (${sqlList(TOKEN_TYPES)})
       AND json_extract(data_json, '$.token') IS NOT NULL
     ORDER BY ledger_sequence ASC, id ASC
     LIMIT 1`,
  );

  const sumByToken = (types: Iterable<string>): Record<string, string> => {
    const totals = new Map<string, bigint>();
    const rows = database
      .prepare(`SELECT contract_id, data_json FROM events WHERE event_type IN (${sqlList(types)})`)
      .all() as { contract_id: string; data_json: string }[];
    for (const row of rows) {
      const data = parsePayload(row.data_json);
      if (!data) continue;
      let token = tokenOf(data);
      if (!token) {
        const source = contractTokenStmt.get(row.contract_id) as { data_json: string } | undefined;
        token = tokenOf((source && parsePayload(source.data_json)) ?? undefined) ?? "unknown";
      }
      totals.set(token, (totals.get(token) ?? 0n) + extractEventAmount(data));
    }
    return Object.fromEntries([...totals].map(([token, total]) => [token, total.toString()]));
  };

  const escrows = database
    .prepare("SELECT COUNT(*) AS cnt FROM events WHERE event_type = 'created'")
    .get() as { cnt: number };
  const openDisputes = database
    .prepare(
      `WITH dispute_marks AS (
         SELECT
           contract_id,
           COALESCE(CAST(json_extract(data_json, '$.milestone_index') AS TEXT), '') AS milestone_key,
           MAX(CASE WHEN event_type = 'dispute' THEN id ELSE 0 END) AS last_dispute_id,
           MAX(CASE WHEN event_type != 'dispute' THEN id ELSE 0 END) AS last_resolve_id
         FROM events
         WHERE event_type IN ('dispute', ${sqlList(RESOLVED_TYPES)})
         GROUP BY contract_id, milestone_key
       )
       SELECT COUNT(*) AS cnt FROM dispute_marks
       WHERE last_dispute_id > last_resolve_id`,
    )
    .get() as { cnt: number };

  return {
    escrows: escrows.cnt,
    funded: sumByToken(FUNDED_TYPES),
    released: sumByToken(RELEASED_TYPES),
    openDisputes: openDisputes.cnt,
  };
}
