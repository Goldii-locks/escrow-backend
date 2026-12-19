import { getDb } from "./db.js";

// ---------------------------------------------------------------------------
// Arbiter directory aggregation (#1175)
// ---------------------------------------------------------------------------

interface ArbiterDirectoryEntry {
  address: string;
  jobs: number;
  disputesRaised: number;
  disputesResolved: number;
  splits: number;
  lastActiveAt: number | null;
}

export interface ArbiterDirectoryResult {
  arbiters: ArbiterDirectoryEntry[];
  nextCursor: string | null;
}

interface ArbiterDirectoryCursor {
  disputesResolved: number;
  address: string;
}

const BASE64_CURSOR_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

const ARBITER_EVENT_TYPES = [
  "init",
  "initialized",
  "arbchg",
  "acceptarb",
  "dispute",
  "dispute_raised",
  "resolve",
  "arbsplit",
  "dispute_resolved",
] as const;

const ARBITER_EVENT_SQL = ARBITER_EVENT_TYPES.map((t) => `'${t}'`).join(", ");

function encodeArbiterDirectoryCursor(
  disputesResolved: number,
  address: string,
): string {
  return Buffer.from(
    JSON.stringify({ r: disputesResolved, a: address }),
    "utf8",
  ).toString("base64url");
}

export function decodeArbiterDirectoryCursor(
  cursor: string,
): ArbiterDirectoryCursor | null {
  if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > 512) {
    return null;
  }
  if (!BASE64_CURSOR_RE.test(cursor)) {
    return null;
  }
  try {
    const normalized = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const raw = Buffer.from(padded, "base64").toString("utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const disputesResolved = obj.r ?? obj.disputesResolved;
    const address = obj.a ?? obj.address;
    if (
      typeof disputesResolved !== "number" ||
      !Number.isSafeInteger(disputesResolved) ||
      disputesResolved < 0
    ) {
      return null;
    }
    if (typeof address !== "string" || address.length === 0 || address.length > 128) {
      return null;
    }
    return { disputesResolved, address };
  } catch {
    return null;
  }
}

function parseJsonObject(dataJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(dataJson);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore invalid json
  }
  return {};
}

function firstNonEmptyString(
  data: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const v = data[key];
    if (typeof v === "string" && v.trim().length > 0) {
      return v.trim();
    }
  }
  return null;
}

function extractMilestoneKey(data: Record<string, unknown>): string {
  for (const key of ["milestone_index", "milestoneIndex", "index", "milestone"]) {
    const v = data[key];
    if (typeof v === "number" && Number.isInteger(v) && v >= 0) {
      return String(v);
    }
    if (typeof v === "string" && /^\d+$/.test(v.trim())) {
      return String(parseInt(v.trim(), 10));
    }
  }
  return "0";
}

function maxTimestamp(current: number | null, candidate: number | null): number | null {
  if (candidate === null || !Number.isFinite(candidate)) return current;
  if (current === null) return candidate;
  return candidate > current ? candidate : current;
}

/**
 * Aggregate every indexed arbiter's jobs, disputes raised, disputes resolved,
 * splits, and last activity timestamp (#1175).
 *
 * Replaced arbiters (`arbchg`):
 * - Only the contract's current (non-replaced) arbiter receives `jobs` credit
 *   and credit for still-open disputes on that contract.
 * - An arbiter replaced via `arbchg` keeps credit exclusively for disputes
 *   they personally resolved (`resolve` / `arbsplit`).
 */
export function getArbiterDirectory(
  options: { limit?: number; cursor?: string } = {},
): ArbiterDirectoryResult {
  const safeLimit = Math.max(1, Math.min(100, options.limit ?? 20));
  const decodedCursor = options.cursor
    ? decodeArbiterDirectoryCursor(options.cursor)
    : null;
  if (options.cursor && !decodedCursor) {
    throw new Error("Invalid pagination cursor");
  }

  const db = getDb();

  const eventRows = db
    .prepare(
      `SELECT id, contract_id, event_type, ledger_sequence, timestamp, data_json
       FROM events
       WHERE event_type IN (${ARBITER_EVENT_SQL})
       ORDER BY contract_id ASC, ledger_sequence ASC, id ASC`,
    )
    .all() as Array<{
      id: number;
      contract_id: string;
      event_type: string;
      ledger_sequence: number;
      timestamp: number | null;
      data_json: string;
    }>;

  const participantRows = db
    .prepare(
      `SELECT contract_id, address
       FROM job_participants
       WHERE role = 'arbiter'`,
    )
    .all() as Array<{ contract_id: string; address: string }>;

  const eventsByContract = new Map<string, typeof eventRows>();
  for (const row of eventRows) {
    const list = eventsByContract.get(row.contract_id);
    if (list) {
      list.push(row);
    } else {
      eventsByContract.set(row.contract_id, [row]);
    }
  }

  const participantFallbackByContract = new Map<string, string[]>();
  for (const row of participantRows) {
    const list = participantFallbackByContract.get(row.contract_id);
    if (list) {
      list.push(row.address);
    } else {
      participantFallbackByContract.set(row.contract_id, [row.address]);
    }
  }

  const allContracts = new Set<string>([
    ...eventsByContract.keys(),
    ...participantFallbackByContract.keys(),
  ]);

  const statsMap = new Map<string, ArbiterDirectoryEntry>();
  const getOrCreate = (address: string): ArbiterDirectoryEntry => {
    let entry = statsMap.get(address);
    if (!entry) {
      entry = {
        address,
        jobs: 0,
        disputesRaised: 0,
        disputesResolved: 0,
        splits: 0,
        lastActiveAt: null,
      };
      statsMap.set(address, entry);
    }
    return entry;
  };

  for (const contractId of allContracts) {
    const rows = eventsByContract.get(contractId) ?? [];

    let currentArbiter: string | null = null;
    let currentAssignedAt: number | null = null;
    const acceptedTimestamps = new Map<string, number | null>();
    const openDisputes = new Map<string, { raisedAt: number | null }>();
    const resolvedDisputes: Array<{
      arbiter: string;
      isSplit: boolean;
      hadDisputeEvent: boolean;
      raisedAt: number | null;
      resolvedAt: number | null;
    }> = [];

    for (const row of rows) {
      const type = row.event_type.toLowerCase();
      const data = parseJsonObject(row.data_json);

      if (type === "init" || type === "initialized") {
        const arbiter = firstNonEmptyString(data, ["arbiter"]);
        if (arbiter) {
          currentArbiter = arbiter;
          currentAssignedAt = maxTimestamp(currentAssignedAt, row.timestamp);
        }
      } else if (type === "arbchg") {
        const nextArbiter = firstNonEmptyString(data, [
          "new_arbiter",
          "newArbiter",
          "arbiter",
          "to",
        ]);
        if (nextArbiter) {
          currentArbiter = nextArbiter;
          currentAssignedAt = row.timestamp;
        }
      } else if (type === "acceptarb") {
        const acceptor: string | null =
          firstNonEmptyString(data, ["arbiter", "actor", "caller"]) ?? currentArbiter;
        if (acceptor) {
          if (currentArbiter === null) {
            currentArbiter = acceptor;
            currentAssignedAt = row.timestamp;
          }
          acceptedTimestamps.set(
            acceptor,
            maxTimestamp(acceptedTimestamps.get(acceptor) ?? null, row.timestamp),
          );
        }
      } else if (type === "dispute" || type === "dispute_raised") {
        const mKey = extractMilestoneKey(data);
        if (!openDisputes.has(mKey)) {
          openDisputes.set(mKey, { raisedAt: row.timestamp });
        }
      } else if (
        type === "resolve" ||
        type === "arbsplit" ||
        type === "dispute_resolved"
      ) {
        const mKey = extractMilestoneKey(data);
        const open = openDisputes.get(mKey);
        if (open) {
          openDisputes.delete(mKey);
        }
        const resolver =
          firstNonEmptyString(data, [
            "arbiter",
            "resolved_by",
            "resolvedBy",
            "actor",
            "caller",
          ]) ?? currentArbiter;
        if (resolver) {
          resolvedDisputes.push({
            arbiter: resolver,
            isSplit: type === "arbsplit",
            hadDisputeEvent: open !== undefined,
            raisedAt: open?.raisedAt ?? null,
            resolvedAt: row.timestamp,
          });
        }
      }
    }

    // Fall back to job_participants only when neither init nor arbchg named an arbiter.
    if (currentArbiter === null) {
      const fallbacks = participantFallbackByContract.get(contractId);
      if (fallbacks && fallbacks.length > 0) {
        currentArbiter = fallbacks[0];
      }
    }

    if (currentArbiter !== null) {
      const entry = getOrCreate(currentArbiter);
      entry.jobs += 1;
      entry.disputesRaised += openDisputes.size;
      entry.lastActiveAt = maxTimestamp(entry.lastActiveAt, currentAssignedAt);
      entry.lastActiveAt = maxTimestamp(
        entry.lastActiveAt,
        acceptedTimestamps.get(currentArbiter) ?? null,
      );
      for (const open of openDisputes.values()) {
        entry.lastActiveAt = maxTimestamp(entry.lastActiveAt, open.raisedAt);
      }
    }

    for (const rd of resolvedDisputes) {
      const entry = getOrCreate(rd.arbiter);
      if (rd.hadDisputeEvent) {
        entry.disputesRaised += 1;
      }
      entry.disputesResolved += 1;
      if (rd.isSplit) {
        entry.splits += 1;
      }
      entry.lastActiveAt = maxTimestamp(entry.lastActiveAt, rd.raisedAt);
      entry.lastActiveAt = maxTimestamp(entry.lastActiveAt, rd.resolvedAt);
    }
  }

  const sorted = [...statsMap.values()].sort((a, b) => {
    if (b.disputesResolved !== a.disputesResolved) {
      return b.disputesResolved - a.disputesResolved;
    }
    return a.address < b.address ? -1 : a.address > b.address ? 1 : 0;
  });

  const filtered =
    decodedCursor !== null
      ? sorted.filter(
          (entry) =>
            entry.disputesResolved < decodedCursor.disputesResolved ||
            (entry.disputesResolved === decodedCursor.disputesResolved &&
              entry.address > decodedCursor.address),
        )
      : sorted;

  const hasMore = filtered.length > safeLimit;
  const page = hasMore ? filtered.slice(0, safeLimit) : filtered;
  const nextCursor =
    hasMore && page.length > 0
      ? encodeArbiterDirectoryCursor(
          page[page.length - 1].disputesResolved,
          page[page.length - 1].address,
        )
      : null;

  return {
    arbiters: page,
    nextCursor,
  };
}
