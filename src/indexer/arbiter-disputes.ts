import { getDb } from "./db.js";

// ---------------------------------------------------------------------------
// Per-arbiter dispute history & resolution outcomes (#1176)
// Kept in its own module so it shares no code with the arbiter directory (#1175).
// ---------------------------------------------------------------------------

type ArbiterDisputeOutcome = "released" | "refunded" | "split";

interface ArbiterDisputeRow {
  contractId: string;
  milestoneIndex: number;
  raisedAt: number | null;
  resolvedAt: number | null;
  resolutionSeconds: number | null;
  outcome: ArbiterDisputeOutcome | null;
  evidenceCount: number;
  escalated: boolean;
}

interface ArbiterDisputeSummary {
  disputes: number;
  open: number;
  released: number;
  refunded: number;
  split: number;
  escalated: number;
}

export interface ArbiterProfileResult {
  address: string;
  summary: ArbiterDisputeSummary;
  disputes: ArbiterDisputeRow[];
  nextCursor: string | null;
}

interface ArbiterDisputeCursor {
  sortTime: number;
  sortEventId: number;
}

const BASE64_CURSOR_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

const PROFILE_EVENT_TYPES = [
  "init",
  "initialized",
  "arbchg",
  "dispute",
  "dispute_raised",
  "evidence",
  "evidence_submitted",
  "dispescal",
  "dispute_escalated",
  "resolve",
  "arbsplit",
  "dispute_resolved",
] as const;

const PROFILE_EVENT_SQL = PROFILE_EVENT_TYPES.map((t) => `'${t}'`).join(", ");

function encodeArbiterDisputeCursor(sortTime: number, sortEventId: number): string {
  return Buffer.from(
    JSON.stringify({ t: sortTime, i: sortEventId }),
    "utf8",
  ).toString("base64url");
}

export function decodeArbiterDisputeCursor(cursor: string): ArbiterDisputeCursor | null {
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
    const sortTime = obj.t ?? obj.sortTime;
    const sortEventId = obj.i ?? obj.sortEventId;
    if (typeof sortTime !== "number" || !Number.isSafeInteger(sortTime)) {
      return null;
    }
    if (
      typeof sortEventId !== "number" ||
      !Number.isSafeInteger(sortEventId) ||
      sortEventId < 0
    ) {
      return null;
    }
    return { sortTime, sortEventId };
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

function firstString(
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

function parseNonNegInt(
  data: Record<string, unknown>,
  keys: readonly string[],
): number {
  for (const key of keys) {
    const v = data[key];
    if (typeof v === "number" && Number.isInteger(v) && v >= 0) {
      return v;
    }
    if (typeof v === "string" && /^\d+$/.test(v.trim())) {
      return parseInt(v.trim(), 10);
    }
  }
  return 0;
}

function parseBigIntField(
  data: Record<string, unknown>,
  keys: readonly string[],
): bigint | null {
  for (const key of keys) {
    const v = data[key];
    if (typeof v === "string" && /^-?\d+$/.test(v.trim())) {
      return BigInt(v.trim());
    }
    if (typeof v === "number" && Number.isInteger(v)) {
      return BigInt(v);
    }
  }
  return null;
}

/**
 * Derive a dispute's resolution outcome (`released`, `refunded`, or `split`)
 * from a `resolve` or `arbsplit` event payload (#1176).
 *
 * `DisputeResolvedEvent` carries `milestone_index`, `arbiter`, `amount`
 * (milestone total) and `paid_amount` (paid to freelancer):
 * - `arbsplit` -> `"split"`
 * - `paid_amount == 0` -> `"refunded"`
 * - `0 < paid_amount < amount` -> `"split"`
 * - `paid_amount >= amount` (or `paid_amount > 0` without `amount`) -> `"released"`
 */
function deriveDisputeOutcome(
  eventType: string,
  data: Record<string, unknown>,
): ArbiterDisputeOutcome {
  const type = eventType.toLowerCase();
  if (type === "arbsplit") {
    return "split";
  }

  const explicitOutcome = firstString(data, ["outcome", "resolution"]);
  if (
    explicitOutcome === "released" ||
    explicitOutcome === "refunded" ||
    explicitOutcome === "split"
  ) {
    return explicitOutcome;
  }

  const releaseFlag = data.release_to_freelancer ?? data.releaseToFreelancer;
  if (typeof releaseFlag === "boolean") {
    return releaseFlag ? "released" : "refunded";
  }

  const paidAmount = parseBigIntField(data, ["paid_amount", "paidAmount"]);
  const totalAmount = parseBigIntField(data, ["amount", "total_amount", "totalAmount"]);
  if (paidAmount !== null) {
    if (paidAmount <= 0n) {
      return "refunded";
    }
    if (totalAmount !== null && totalAmount > 0n && paidAmount < totalAmount) {
      return "split";
    }
    return "released";
  }

  const freelancerAmount = parseBigIntField(data, [
    "freelancer_amount",
    "freelancerAmount",
  ]);
  const clientAmount = parseBigIntField(data, ["client_amount", "clientAmount"]);
  if (freelancerAmount !== null || clientAmount !== null) {
    const f = freelancerAmount ?? 0n;
    const c = clientAmount ?? 0n;
    if (f > 0n && c > 0n) return "split";
    if (f <= 0n && c > 0n) return "refunded";
    return "released";
  }

  return "released";
}

interface DisputeEpisode {
  contractId: string;
  milestoneIndex: number;
  raisedAt: number | null;
  resolvedAt: number | null;
  outcome: ArbiterDisputeOutcome | null;
  evidenceCount: number;
  escalated: boolean;
  arbiter: string | null;
  sortTime: number;
  sortEventId: number;
}

/**
 * Fetch an arbiter's dispute history, resolution outcomes, and summary counts,
 * ordered newest first with cursor pagination (#1176).
 *
 * Unknown addresses return an empty list and zeroed summary (never 404).
 * Party addresses are never included in dispute rows.
 */
export function getArbiterDisputes(
  address: string,
  options: { limit?: number; cursor?: string } = {},
): ArbiterProfileResult {
  const safeLimit = Math.max(1, Math.min(100, options.limit ?? 20));
  const decodedCursor = options.cursor
    ? decodeArbiterDisputeCursor(options.cursor)
    : null;
  if (options.cursor && !decodedCursor) {
    throw new Error("Invalid pagination cursor");
  }

  const db = getDb();

  // Discover candidate contracts where this address is/was an arbiter:
  // 1) job_participants (indexed on address)
  // 2) arbchg / resolve / arbsplit / dispute_resolved events naming this arbiter
  const participantContracts = db
    .prepare(
      `SELECT DISTINCT contract_id
       FROM job_participants
       WHERE address = ? AND role = 'arbiter'`,
    )
    .all(address) as Array<{ contract_id: string }>;

  const directArbiterEvents = db
    .prepare(
      `SELECT DISTINCT contract_id
       FROM events
       WHERE event_type IN ('arbchg', 'resolve', 'arbsplit', 'dispute_resolved')
         AND (
           json_extract(data_json, '$.arbiter') = ?
           OR json_extract(data_json, '$.new_arbiter') = ?
           OR json_extract(data_json, '$.newArbiter') = ?
           OR json_extract(data_json, '$.resolved_by') = ?
           OR json_extract(data_json, '$.resolvedBy') = ?
         )`,
    )
    .all(address, address, address, address, address) as Array<{ contract_id: string }>;

  const contractIds = Array.from(
    new Set<string>([
      ...participantContracts.map((r) => r.contract_id),
      ...directArbiterEvents.map((r) => r.contract_id),
    ]),
  );

  const allDisputes: DisputeEpisode[] = [];

  if (contractIds.length > 0) {
    const selectContractEvents = db.prepare(
      `SELECT id, event_type, ledger_sequence, timestamp, data_json
       FROM events
       WHERE contract_id = ?
         AND event_type IN (${PROFILE_EVENT_SQL})
       ORDER BY ledger_sequence ASC, id ASC`,
    );

    const participantFallbackStmt = db.prepare(
      `SELECT address FROM job_participants
       WHERE contract_id = ? AND role = 'arbiter'
       LIMIT 1`,
    );

    for (const contractId of contractIds) {
      const rows = selectContractEvents.all(contractId) as Array<{
        id: number;
        event_type: string;
        ledger_sequence: number;
        timestamp: number | null;
        data_json: string;
      }>;

      let currentArbiter: string | null = null;
      const openByMilestone = new Map<number, DisputeEpisode>();
      const finished: DisputeEpisode[] = [];

      for (const row of rows) {
        const type = row.event_type.toLowerCase();
        const data = parseJsonObject(row.data_json);

        if (type === "init" || type === "initialized") {
          const initArbiter = firstString(data, ["arbiter"]);
          if (initArbiter) {
            currentArbiter = initArbiter;
          }
        } else if (type === "arbchg") {
          const nextArbiter = firstString(data, [
            "new_arbiter",
            "newArbiter",
            "arbiter",
            "to",
          ]);
          if (nextArbiter) {
            currentArbiter = nextArbiter;
            for (const openEp of openByMilestone.values()) {
              openEp.arbiter = nextArbiter;
            }
          }
        } else if (type === "dispute" || type === "dispute_raised") {
          const milestoneIndex = parseNonNegInt(data, [
            "milestone_index",
            "milestoneIndex",
            "index",
            "milestone",
          ]);
          if (!openByMilestone.has(milestoneIndex)) {
            openByMilestone.set(milestoneIndex, {
              contractId,
              milestoneIndex,
              raisedAt: row.timestamp,
              resolvedAt: null,
              outcome: null,
              evidenceCount: 0,
              escalated: false,
              arbiter: currentArbiter,
              sortTime: row.timestamp ?? 0,
              sortEventId: row.id,
            });
          }
        } else if (type === "evidence" || type === "evidence_submitted") {
          const milestoneIndex = parseNonNegInt(data, [
            "milestone_index",
            "milestoneIndex",
            "index",
            "milestone",
          ]);
          const openEp = openByMilestone.get(milestoneIndex);
          if (openEp) {
            openEp.evidenceCount += 1;
          }
        } else if (type === "dispescal" || type === "dispute_escalated") {
          const milestoneIndex = parseNonNegInt(data, [
            "milestone_index",
            "milestoneIndex",
            "index",
            "milestone",
          ]);
          const openEp = openByMilestone.get(milestoneIndex);
          if (openEp) {
            openEp.escalated = true;
          }
        } else if (
          type === "resolve" ||
          type === "arbsplit" ||
          type === "dispute_resolved"
        ) {
          const milestoneIndex = parseNonNegInt(data, [
            "milestone_index",
            "milestoneIndex",
            "index",
            "milestone",
          ]);
          const resolver =
            firstString(data, [
              "arbiter",
              "resolved_by",
              "resolvedBy",
              "actor",
              "caller",
            ]) ?? currentArbiter;
          const outcome = deriveDisputeOutcome(type, data);
          const openEp = openByMilestone.get(milestoneIndex);
          if (openEp) {
            openByMilestone.delete(milestoneIndex);
            openEp.resolvedAt = row.timestamp;
            openEp.outcome = outcome;
            openEp.arbiter = resolver ?? openEp.arbiter;
            finished.push(openEp);
          } else {
            finished.push({
              contractId,
              milestoneIndex,
              raisedAt: null,
              resolvedAt: row.timestamp,
              outcome,
              evidenceCount: 0,
              escalated: false,
              arbiter: resolver,
              sortTime: row.timestamp ?? 0,
              sortEventId: row.id,
            });
          }
        }
      }

      // If no init/arbchg set currentArbiter, fall back to job_participants.
      if (currentArbiter === null) {
        const fb = participantFallbackStmt.get(contractId) as
          | { address: string }
          | undefined;
        if (fb) {
          currentArbiter = fb.address;
          for (const openEp of openByMilestone.values()) {
            if (openEp.arbiter === null) openEp.arbiter = currentArbiter;
          }
          for (const ep of finished) {
            if (ep.arbiter === null) ep.arbiter = currentArbiter;
          }
        }
      }

      for (const ep of [...finished, ...openByMilestone.values()]) {
        if (ep.arbiter === address) {
          allDisputes.push(ep);
        }
      }
    }
  }

  // Summary covers every dispute for this arbiter, independent of paging.
  const summary: ArbiterDisputeSummary = {
    disputes: allDisputes.length,
    open: 0,
    released: 0,
    refunded: 0,
    split: 0,
    escalated: 0,
  };
  for (const ep of allDisputes) {
    if (ep.outcome === null) {
      summary.open += 1;
    } else if (ep.outcome === "released") {
      summary.released += 1;
    } else if (ep.outcome === "refunded") {
      summary.refunded += 1;
    } else if (ep.outcome === "split") {
      summary.split += 1;
    }
    if (ep.escalated) {
      summary.escalated += 1;
    }
  }

  // Newest first with strict total order on (sortTime DESC, sortEventId DESC).
  allDisputes.sort((a, b) => {
    if (b.sortTime !== a.sortTime) return b.sortTime - a.sortTime;
    return b.sortEventId - a.sortEventId;
  });

  const afterCursor =
    decodedCursor !== null
      ? allDisputes.filter(
          (ep) =>
            ep.sortTime < decodedCursor.sortTime ||
            (ep.sortTime === decodedCursor.sortTime &&
              ep.sortEventId < decodedCursor.sortEventId),
        )
      : allDisputes;

  const hasMore = afterCursor.length > safeLimit;
  const pageEpisodes = hasMore ? afterCursor.slice(0, safeLimit) : afterCursor;

  const disputes: ArbiterDisputeRow[] = pageEpisodes.map((ep) => ({
    contractId: ep.contractId,
    milestoneIndex: ep.milestoneIndex,
    raisedAt: ep.raisedAt,
    resolvedAt: ep.resolvedAt,
    resolutionSeconds:
      ep.resolvedAt !== null && ep.raisedAt !== null
        ? ep.resolvedAt - ep.raisedAt
        : null,
    outcome: ep.outcome,
    evidenceCount: ep.evidenceCount,
    escalated: ep.escalated,
  }));

  const nextCursor =
    hasMore && pageEpisodes.length > 0
      ? encodeArbiterDisputeCursor(
          pageEpisodes[pageEpisodes.length - 1].sortTime,
          pageEpisodes[pageEpisodes.length - 1].sortEventId,
        )
      : null;

  return {
    address,
    summary,
    disputes,
    nextCursor,
  };
}
