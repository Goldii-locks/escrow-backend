import { Server } from "@stellar/stellar-sdk/rpc";
import type { Api } from "@stellar/stellar-sdk/rpc";


import { scValToNative } from "@stellar/stellar-sdk";
import type { xdr } from "@stellar/stellar-sdk";
import {
  insertEventBatch,
  insertHistoricalEventBatch,
  recordUndecodableEvent,
  getUndecodableEvents,
  deleteUndecodableEvent,
  type UndecodableStoredEvent,
  getActiveContractIds,
  getAllContracts,
  getActiveContractsWithPointers,
  updateContractPointer,
  registerContract,
  recordSkippedLedgerRange,
  adjustPollerInterval,
  resetPollerThrottleState,
  verifySchemaUpToDate,
  assertSchemaValid,
  getDb,
  getIndexerStateValue,
  setIndexerStateValue,
  pruneOldAuditLogs,
  type EventRow,
} from "./db.js";
import {
  isVacuumLocked,
  pruneOldEvents,
} from "./sqlite_vacuum_cleaner.js";
import type Database from "better-sqlite3";
import { RpcPollerClient, type RpcPollerClientOptions } from "./rpc-poller-client.js";
import {
  createFailoverServer,
  recordNodeFailure,
  recordNodeSuccess,
} from "./failover-recovery.js";
import {
  IndexerRunnerFailureMonitor,
  adjustIndexerRunnerPollInterval,
} from "./indexer_runner.js";
import { deliverWebhooks, pruneWebhookDeliveries } from "./webhook-delivery.js";
import { enqueueEmailNotifications, sendDueAutoReleaseReminders } from "./email-delivery.js";
import { buildGetEventsRequest } from "./event_type_filter.js";
import { invalidateJobStateForEvents } from "./job-state-cache.js";
import { invalidateContractCaches } from "../routes/jobs/caches.js";
import { formatError } from "../utils/format-error.js";
import { config } from "../config.js";
import { rpcAllowHttp } from "../utils/rpc-allow-http.js";
import logger from "../utils/logger.js";
import { redactUrl, redactUrlsInText } from "../utils/log-redaction.js";
import { captureError } from "../utils/error-reporting.js";
import { sendOpsAlert } from "../utils/ops-alerts.js";
import { stringifyWithBigInt } from "../utils/safe-json.js";

// ---------------------------------------------------------------------------
// RPC exponential backoff retry (#249)
// ---------------------------------------------------------------------------
// All RPC calls in the indexer poll loop go through RpcPollerClient, which
// retries transient failures (timeouts, connection resets, rate limits, 5xx)
// with a doubling backoff up to maxRetries, then resets on success.
// Under test the backoff is collapsed to ~1ms: a rejected RPC mock would
// otherwise spend ~31s walking the production backoff curve before the poll
// reports failure, blowing past Jest's default timeout.

const rpcClientOptions: RpcPollerClientOptions = {
  maxRetries: config.indexerRpcMaxRetries,
  initialBackoffMs: config.indexerRpcInitialBackoffMs,
  backoffMultiplier: config.indexerRpcBackoffMultiplier,
  maxBackoffMs: config.indexerRpcMaxBackoffMs,
};

// ---------------------------------------------------------------------------
// RPC node failover (#531)
// ---------------------------------------------------------------------------
// SOROBAN_RPC_URLS lists the candidate nodes (comma-separated) and defaults to
// [SOROBAN_RPC_URL]. With a single node the poller behaves exactly as before
// and never touches the failover tables. With several, poll outcomes feed the
// node health record and an unhealthy active node triggers re-selection.
// Retrying a single node stays with RpcPollerClient (#249).
const RPC_URLS = (process.env.SOROBAN_RPC_URLS || "")
  .split(",")
  .map((url) => url.trim())
  .filter(Boolean);
if (RPC_URLS.length === 0) RPC_URLS.push(config.sorobanRpcUrl);
const FAILOVER_ENABLED = RPC_URLS.length > 1;

let activeNodeUrl = RPC_URLS[0];
let rpcClient = new RpcPollerClient(activeNodeUrl, rpcClientOptions);
let failoverNodeSelected = false;

/** Pick the healthiest configured node and rebuild the client against it. */
async function selectRpcNode(): Promise<void> {
  const selected = await createFailoverServer(RPC_URLS, (url) =>
    new Server(url, { allowHttp: rpcAllowHttp(url), timeout: config.rpcTimeoutMs })
  );
  failoverNodeSelected = true;
  if (!selected) return;
  if (selected.nodeUrl !== activeNodeUrl) {
    logger.warn("Switching indexer RPC node", {
      from: redactUrl(activeNodeUrl),
      to: redactUrl(selected.nodeUrl),
    });
  }
  activeNodeUrl = selected.nodeUrl;
  rpcClient = new RpcPollerClient(activeNodeUrl, {
    ...rpcClientOptions,
    server: selected.server,
  });
}

async function recordActiveNodeSuccess(): Promise<void> {
  if (FAILOVER_ENABLED) await recordNodeSuccess(activeNodeUrl);
}

async function recordActiveNodeFailure(err: unknown): Promise<void> {
  if (!FAILOVER_ENABLED) return;
  try {
    const health = await recordNodeFailure(activeNodeUrl, formatError(err));
    if (health && !health.isHealthy) await selectRpcNode();
  } catch (failoverErr) {
    logger.error("RPC node failover failed", { error: formatError(failoverErr) });
  }
}

/** Active RPC node URL the indexer is polling. */
export function getActiveRpcNodeUrl(): string {
  return activeNodeUrl;
}

/** The active Server instance used by the indexer poller (#926). */
export function getActiveServer(): Server {
  return rpcClient.underlyingServer as Server;
}

// ---------------------------------------------------------------------------
// Failure and stall tracking for the poll loop (#253, #271)
// ---------------------------------------------------------------------------
// Consecutive failures escalate to an alert once the threshold is reached, and
// a poll loop that stops succeeding for longer than the stall threshold is
// reported even while individual polls keep "working".

const failureMonitor = new IndexerRunnerFailureMonitor({
  name: "indexer_runner",
  failureThreshold: config.indexerRunnerFailureThreshold,
  stallThresholdMs: config.indexerRunnerStallThresholdMs,
});

export function getConsecutiveFailures(): number {
  return failureMonitor.getConsecutiveFailures();
}

export function getLastSuccessfulPollAt(): number | null {
  return failureMonitor.getLastSuccessfulAt();
}

// #893: ledger lag seen by the last *successful* cycle. Derived from the chain
// head the poll already fetched, so readiness needs no extra RPC call.
let lastObservedLedgerLag: number | null = null;

/** Chain head minus the furthest ledger actually stored last poll. */
export function getLastObservedLedgerLag(): number | null {
  return lastObservedLedgerLag;
}

export function resetFailureState(): void {
  failureMonitor.reset();
  lastObservedLedgerLag = null;
  resetPollDiagnosticsThrottle();
}

// ---------------------------------------------------------------------------
// Dynamic poll interval (#265)
// ---------------------------------------------------------------------------

const POLL_INTERVAL_MIN_MS = config.pollIntervalMs;
const POLL_INTERVAL_MAX_MS = config.pollIntervalMaxMs;
const POLL_INTERVAL_BACKOFF = 2;

/**
 * Next poll delay given the current one and whether the last poll saw activity.
 *
 * Idle polls back off geometrically up to POLL_INTERVAL_MAX_MS; the first
 * active poll drops straight back to the minimum. Pure function so the backoff
 * curve can be reasoned about (and tested) without running the loop.
 */
export function nextPollIntervalMs(
  currentIntervalMs: number,
  sawActivity: boolean,
): number {
  if (sawActivity) return POLL_INTERVAL_MIN_MS;
  return Math.min(currentIntervalMs * POLL_INTERVAL_BACKOFF, POLL_INTERVAL_MAX_MS);
}

let currentPollIntervalMs = POLL_INTERVAL_MIN_MS;

/** The interval the poll loop is currently waiting between cycles. */
export function getCurrentPollIntervalMs(): number {
  return currentPollIntervalMs;
}

/**
 * Resolve an RPC event's close time to epoch seconds.
 *
 * Missing or unparseable `ledgerClosedAt` yields `null` (stored as NULL since
 * migration v9) — never the wall-clock time, so backfills can't stamp old
 * events with today's date, and invalid strings can't become NaN (#708).
 */
export function toEventTimestamp(ledgerClosedAt: unknown): number | null {
  if (typeof ledgerClosedAt !== "string" || ledgerClosedAt.trim() === "") {
    logger.warn("Indexer event missing ledgerClosedAt – storing NULL timestamp");
    return null;
  }
  const millis = new Date(ledgerClosedAt).getTime();
  if (!Number.isFinite(millis)) {
    logger.warn("Indexer event has invalid ledgerClosedAt – storing NULL timestamp", {
      ledgerClosedAt,
    });
    return null;
  }
  return Math.floor(millis / 1000);
}

// NOTE: topics_json is NULL for rows indexed before migration 20. Historical
// topics are unrecoverable from the database — their XDR was never stored.
// To recover them, re-import events through POST /api/admin/backfill.
/** Map an RPC event notification onto the row shape `events` stores. */
function toEventRow(event: Api.EventResponse, fallbackContractId: string): EventRow {
  const decodedType = scValToNative(event.topic[0]);
  if (typeof decodedType !== "string") {
    throw new Error(
      `event topic[0] decoded to ${typeof decodedType} (expected string); event_id=${event.id ?? "unknown"}`,
    );
  }
  const extraTopics = event.topic.slice(1);
  const topicsJson =
    extraTopics.length > 0
      ? stringifyWithBigInt(extraTopics.map((t) => scValToNative(t)))
      : null;
  return {
    contractId: event.contractId?.contractId() ?? fallbackContractId,
    eventType: decodedType,
    ledgerSequence: event.ledger,
    timestamp: toEventTimestamp(event.ledgerClosedAt),
    // i128/u64 event fields decode to bigint; store them as decimal strings
    // like the API does (#719).
    dataJson: stringifyWithBigInt(scValToNative(event.value)),
    topicsJson,
    eventId:
      typeof event.id === "string" && event.id
        ? event.id
        : (() => {
            // Older RPC nodes still send the legacy pagingToken (#607).
            const token = (event as { pagingToken?: unknown }).pagingToken;
            return typeof token === "string" && token ? token : undefined;
          })(),
    // The transaction hash lets the UI link the event to a block explorer (#700).
    txHash: typeof event.txHash === "string" ? event.txHash : null,
  };
}

/** Raw XDR for an event part, or null if it cannot even be serialized. */
type XdrSerializable = { toXDR(format: "base64"): string };
function rawXdr(part: unknown): string | null {
  try {
    if (Array.isArray(part)) {
      return JSON.stringify((part as XdrSerializable[]).map((p) => p.toXDR("base64")));
    }
    return part ? (part as XdrSerializable).toXDR("base64") : null;
  } catch {
    return null;
  }
}

/**
 * Decode events one at a time (#658). An event that cannot be decoded is
 * written to undecodable_events with its raw XDR and the error, a warning is
 * logged, and the rest of the page is still processed.
 */
function decodeEventsIsolated(
  events: Parameters<typeof toEventRow>[0][],
  fallbackContractId: string,
): EventRow[] {
  const rows: EventRow[] = [];
  for (const event of events) {
    try {
      rows.push(toEventRow(event, fallbackContractId));
    } catch (err) {
      const errorMessage = formatError(err);
      try {
        recordUndecodableEvent({
          eventId: event?.id ?? null,
          ledgerSequence: event?.ledger ?? null,
          contractId: fallbackContractId,
          topicXdr: rawXdr(event?.topic),
          valueXdr: rawXdr(event?.value),
          errorMessage,
        });
      } catch (recordErr) {
        logger.error("Failed to record undecodable event", {
          error: formatError(recordErr),
        });
      }
      logger.warn("Skipping undecodable event", {
        eventId: event?.id,
        ledger: event?.ledger,
        error: errorMessage,
      });
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Retry undecodable events after a decoder fix (#933)
// ---------------------------------------------------------------------------

export interface UndecodableRetryResult {
  retried: number;
  recovered: number;
  stillFailing: number;
}

interface StellarXdrApi {
  ScVal: {
    fromXDR(data: string, format: "base64"): xdr.ScVal;
  };
}

/** Rehydrate the topic ScVals saved by `rawXdr` into real XDR values. */
function decodeStoredTopic(raw: string | null, stellarXdr: StellarXdrApi): xdr.ScVal[] {
  if (!raw) throw new Error("missing topic XDR");
  const encoded: unknown = raw.trim().startsWith("[") ? JSON.parse(raw) : [raw];
  if (!Array.isArray(encoded) || encoded.length === 0) {
    throw new Error("invalid topic XDR");
  }
  return encoded.map((part) => {
    if (typeof part !== "string" || part.length === 0) {
      throw new Error("invalid topic XDR part");
    }
    return stellarXdr.ScVal.fromXDR(part, "base64");
  });
}

/**
 * Decode a stored undecodable row with the current `toEventRow` logic. The
 * ledger close time was never persisted, so the recovered timestamp is null.
 */
function toEventRowFromStored(
  row: UndecodableStoredEvent,
  stellarXdr: StellarXdrApi,
): EventRow {
  if (row.ledgerSequence === null) throw new Error("missing ledger sequence");
  if (!Number.isInteger(row.ledgerSequence) || row.ledgerSequence < 1) {
    throw new Error("invalid ledger sequence");
  }
  if (!row.valueXdr) throw new Error("missing value XDR");
  const contractId = row.contractId ?? "";
  const event = {
    contractId: { contractId: () => contractId },
    topic: decodeStoredTopic(row.topicXdr, stellarXdr),
    ledger: row.ledgerSequence,
    ledgerClosedAt: "",
    id: row.eventId ?? undefined,
    txHash: null,
    value: stellarXdr.ScVal.fromXDR(row.valueXdr, "base64"),
  } as unknown as Api.EventResponse;
  return toEventRow(event, contractId);
}

/**
 * Re-run the current decoder over stored undecodable rows, insert the ones that
 * now decode through the normal event-write queue, deliver their ledger range
 * to webhook subscribers, and remove the successfully recovered rows.
 */
export async function retryUndecodableEvents(): Promise<UndecodableRetryResult> {
  const { xdr: stellarXdrModule } = await import("@stellar/stellar-sdk");
  const stellarXdr = stellarXdrModule as unknown as StellarXdrApi;
  const rows = getUndecodableEvents();
  const decoded: Array<{ id: number; row: EventRow }> = [];
  let stillFailing = 0;

  for (const stored of rows) {
    try {
      decoded.push({ id: stored.id, row: toEventRowFromStored(stored, stellarXdr) });
    } catch (err) {
      stillFailing += 1;
      logger.warn("Undecodable event still failing after retry", {
        id: stored.id,
        error: formatError(err),
      });
    }
  }

  if (decoded.length > 0) {
    const ledgers = decoded.map(({ row }) => row.ledgerSequence);
    const startLedger = Math.min(...ledgers);
    const endLedger = Math.max(...ledgers);
    await enqueueHistoricalEventInsert(
      decoded.map(({ row }) => row),
      { startLedger, endLedger },
    );
    await deliverWebhooks(startLedger, endLedger);
    for (const { id } of decoded) deleteUndecodableEvent(id);
  }

  return { retried: rows.length, recovered: decoded.length, stillFailing };
}

// ---------------------------------------------------------------------------
// Poll diagnostics (#270)
// ---------------------------------------------------------------------------

const POLL_DIAGNOSTIC_LOG_MIN_INTERVAL_MS =
  config.pollDiagnosticLogMinIntervalMs;
let lastPollDiagnosticAt = 0;
let stallWindowReported = false;

interface StallWindow {
  elapsedMsSinceLastSuccess: number;
  stallThresholdMs: number;
}

/** Clear the diagnostics throttle so the next poll logs unconditionally. */
export function resetPollDiagnosticsThrottle(): void {
  lastPollDiagnosticAt = 0;
  stallWindowReported = false;
}

/**
 * One debug line per poll carrying duration and payload size.
 *
 * Only byte counts are logged, never the payload itself — event data carries
 * participant wallet addresses and amounts that have no business in a log.
 *
 * Throttled to at most one line per POLL_DIAGNOSTIC_LOG_MIN_INTERVAL_MS so a
 * fast poll loop cannot flood the log.
 */
function logPollDiagnostics(
  elapsedMs: number,
  batch: EventRow[],
  stall: StallWindow | null = null,
): void {
  const now = Date.now();

  // The first line carrying a stall window is new information, so it is never
  // throttled away; repeats of it are.
  const stallWindowIsNews = stall !== null && !stallWindowReported;

  if (
    !stallWindowIsNews &&
    POLL_DIAGNOSTIC_LOG_MIN_INTERVAL_MS > 0 &&
    lastPollDiagnosticAt > 0 &&
    now - lastPollDiagnosticAt < POLL_DIAGNOSTIC_LOG_MIN_INTERVAL_MS
  ) {
    return;
  }
  lastPollDiagnosticAt = now;
  if (stall !== null) stallWindowReported = true;

  const totalPayloadBytes = batch.reduce(
    (sum, row) => sum + Buffer.byteLength(row.dataJson, "utf8"),
    0,
  );
  const avgPayloadBytes =
    batch.length > 0 ? Math.round(totalPayloadBytes / batch.length) : 0;
  const rounded = Math.round(elapsedMs);

  const stallSegment = stall
    ? ` | Poller stall diagnostics elapsedMsSinceLastSuccess=${stall.elapsedMsSinceLastSuccess}` +
      ` stallThresholdMs=${stall.stallThresholdMs}`
    : "";

  logger.debug(
    `RPC getEvents diagnostics elapsedMs=${rounded} payloadSizeBytes=${totalPayloadBytes}` +
      stallSegment,
    {
      elapsedMs: rounded,
      payloadSizeBytes: totalPayloadBytes,
      totalPayloadBytes,
      avgPayloadBytes,
      eventCount: batch.length,
      ...(stall ?? {}),
    },
  );
}

// ---------------------------------------------------------------------------
// Historical range import (#254)
// ---------------------------------------------------------------------------

/** Upper bound on how many ledgers a single backfill may cover. */
export const MAX_LEDGERS_PER_IMPORT = config.maxLedgersPerImport;

const HISTORICAL_PAGE_SIZE = 100;

export interface HistoricalRangeValidation {
  valid: boolean;
  error?: string;
}

export interface HistoricalImportResult {
  eventsFound: number;
  eventsImported: number;
}

export async function getLatestLedgerSequence(): Promise<number> {
  return (await rpcClient.getLatestLedger()).sequence;
}

/**
 * Check a requested backfill window against the chain head and the per-import
 * ceiling. Pure, so callers can validate before opening any RPC connection.
 */
export function validateHistoricalRange(
  startLedger: number,
  endLedger: number,
  chainHeadLedger: number,
): HistoricalRangeValidation {
  if (!Number.isInteger(startLedger) || startLedger <= 0) {
    return { valid: false, error: "startLedger must be a positive integer" };
  }
  if (!Number.isInteger(endLedger) || endLedger <= 0) {
    return { valid: false, error: "endLedger must be a positive integer" };
  }
  if (startLedger > endLedger) {
    return { valid: false, error: "startLedger must be <= endLedger" };
  }
  if (endLedger > chainHeadLedger) {
    return {
      valid: false,
      error:
        `endLedger ${endLedger} does not exist yet – ` +
        `the chain head is ${chainHeadLedger}`,
    };
  }

  const span = endLedger - startLedger + 1;
  if (span > MAX_LEDGERS_PER_IMPORT) {
    return {
      valid: false,
      error:
        `range covers ${span} ledgers, exceeding the ` +
        `${MAX_LEDGERS_PER_IMPORT}-ledger maximum per import`,
    };
  }

  return { valid: true };
}

/**
 * Import a historical ledger window without disturbing the live poller.
 *
 * Rows go through `insertHistoricalEventBatch`, which keeps the live ledger
 * pointer where it is and relies on the same UNIQUE constraint as the poller —
 * so re-running an import is idempotent. Pages are followed by cursor until a
 * short page signals the range is fully collected.
 */
export async function fetchHistoricalEvents(
  startLedger: number,
  endLedger: number,
  contractId?: string,
  onProgress?: (result: HistoricalImportResult) => void,
): Promise<HistoricalImportResult> {
  const chainHead = (await rpcClient.getLatestLedger()).sequence;
  const validation = validateHistoricalRange(startLedger, endLedger, chainHead);
  if (!validation.valid) {
    throw new Error(`Invalid historical range: ${validation.error}`);
  }

  let contractIds: string[] = contractId ? [contractId] : getActiveContractIds();
  const fallbackContractId = config.contractId;
  if (contractIds.length === 0 && fallbackContractId) {
    contractIds = [fallbackContractId];
  }

  let eventsFound = 0;
  let eventsImported = 0;
  let cursor: string | undefined;

  for (;;) {
    // Cursor mode supersedes the ledger window once paging has started; sending
    // both is rejected by the RPC.
    const params = cursor
      ? { cursor, limit: HISTORICAL_PAGE_SIZE }
      : { startLedger, endLedger, contractIds, limit: HISTORICAL_PAGE_SIZE };

    const page = await rpcClient.getEvents(params);
    const pageEvents: Api.EventResponse[] = page?.events ?? [];
    if (pageEvents.length === 0) break;

    eventsFound += pageEvents.length;

    const batch: EventRow[] = decodeEventsIsolated(pageEvents, contractIds[0] ?? "")
      .filter(
        (row) =>
          row.ledgerSequence >= startLedger && row.ledgerSequence <= endLedger,
      );

    if (batch.length > 0) {
      const result = await enqueueHistoricalEventInsert(batch, { startLedger, endLedger });
      eventsImported += result.inserted;
      if (result.inserted > 0) invalidateJobStateForEvents(batch);
    }
    onProgress?.({ eventsFound, eventsImported });

    cursor = page?.cursor;
    if (pageEvents.length < HISTORICAL_PAGE_SIZE || !cursor) break;
  }

  logger.info("Historical import complete", {
    startLedger,
    endLedger,
    eventsFound,
    eventsImported,
  });

  return { eventsFound, eventsImported };
}

// ---------------------------------------------------------------------------
// One-shot configured backfill (#675)
// ---------------------------------------------------------------------------
// LEDGER_RANGE_START/END used to be checked inside pollEvents(), so every poll
// cycle re-imported the same window and live indexing never ran while they
// were set. The window is now imported once at startup, completion is
// recorded in indexer_state, and the live loop starts afterwards.

export type HistoricalBackfillStatus =
  | "not_configured"
  | "already_complete"
  | "completed"
  | "failed";

export interface HistoricalBackfillOutcome {
  status: HistoricalBackfillStatus;
  startLedger?: number;
  endLedger?: number;
  result?: HistoricalImportResult;
  error?: string;
}

/** Read LEDGER_RANGE_START/END; a single bound means a one-ledger window. */
export function resolveConfiguredBackfillRange():
  | { startLedger: number; endLedger: number }
  | null {
  const startRaw = process.env.LEDGER_RANGE_START;
  const endRaw = process.env.LEDGER_RANGE_END;
  if (!startRaw && !endRaw) return null;
  return {
    startLedger: parseInt(startRaw || endRaw || "0", 10),
    endLedger: parseInt(endRaw || startRaw || "0", 10),
  };
}

/** indexer_state key recording that a given window has been imported. */
export function historicalBackfillStateKey(startLedger: number, endLedger: number): string {
  return `historical_backfill:${startLedger}-${endLedger}`;
}

let backfillInFlight: Promise<HistoricalBackfillOutcome> | null = null;

/**
 * Import the LEDGER_RANGE_START/END window unless indexer_state shows it was
 * already imported. Never throws: a failed import is logged, left unrecorded
 * so the next startup retries it, and does not block live polling.
 * Concurrent callers share one run.
 */
export function runConfiguredHistoricalBackfill(): Promise<HistoricalBackfillOutcome> {
  if (!backfillInFlight) {
    backfillInFlight = doConfiguredHistoricalBackfill().finally(() => {
      backfillInFlight = null;
    });
  }
  return backfillInFlight;
}

async function doConfiguredHistoricalBackfill(): Promise<HistoricalBackfillOutcome> {
  const range = resolveConfiguredBackfillRange();
  if (!range) return { status: "not_configured" };

  const { startLedger, endLedger } = range;
  const stateKey = historicalBackfillStateKey(startLedger, endLedger);

  const recorded = getIndexerStateValue(stateKey);
  if (recorded !== undefined) {
    logger.info("Historical backfill already complete – skipping", {
      startLedger,
      endLedger,
      recorded,
    });
    return { status: "already_complete", startLedger, endLedger };
  }

  try {
    const result = await fetchHistoricalEvents(startLedger, endLedger);
    setIndexerStateValue(
      stateKey,
      JSON.stringify({ completedAt: new Date().toISOString(), ...result }),
    );
    logger.info("Historical backfill recorded as complete", {
      startLedger,
      endLedger,
      ...result,
    });
    return { status: "completed", startLedger, endLedger, result };
  } catch (err) {
    const error = formatError(err);
    logger.error("Historical backfill failed – continuing with live polling", {
      startLedger,
      endLedger,
      error,
    });
    return { status: "failed", startLedger, endLedger, error };
  }
}

// ---------------------------------------------------------------------------
// Memory queue lock for concurrent event inserts (#251)
// ---------------------------------------------------------------------------
// A single promise chain acts as an in-memory queue so overlapping
// indexer_runner executions serialize their writes to the events table and the
// ledger pointer. Without this, concurrent notifications could interleave the
// atomic batch + pointer update and produce conflicting/duplicate entries.
let eventInsertTail: Promise<void> = Promise.resolve();

/**
 * Reset the in-memory event-insert queue lock (used by tests).
 */
export function resetEventInsertQueueForTests(): void {
  eventInsertTail = Promise.resolve();
}

/** Drop the per-contract HTTP caches affected by a batch of indexed events. */
function invalidateContractCachesForEvents(
  rows: ReadonlyArray<{ contractId: string }>,
): void {
  for (const contractId of new Set(rows.map((row) => row.contractId))) {
    invalidateContractCaches(contractId);
  }
}

/**
 * Enqueue an event batch write behind a memory queue lock.
 *
 * Concurrent callers are chained onto a single promise tail and executed one at
 * a time, preserving the atomicity of `insertEventBatch` and preventing
 * duplicate or conflicting inserts from overlapping iterations.
 */
export function enqueueEventInsert(
  events: EventRow[],
  newLedger: number,
): Promise<void> {
  return enqueueEventWrite(() => {
    insertEventBatch(events, newLedger);
    // New events can change on-chain job state: drop cached state for every
    // contract in the batch as soon as it is stored (#679). The per-contract
    // whitelist/countdown/fee caches must go too (#934).
    invalidateJobStateForEvents(events);
    invalidateContractCachesForEvents(events);
  });
}

export function enqueueHistoricalEventInsert(
  events: EventRow[],
  range: { startLedger: number; endLedger: number },
): Promise<{ inserted: number }> {
  return enqueueEventWrite(() => {
    const result = insertHistoricalEventBatch(events, range);
    invalidateJobStateForEvents(events);
    invalidateContractCachesForEvents(events);
    return result;
  });
}

function enqueueEventWrite<T>(write: () => T): Promise<T> {
  const run = eventInsertTail.then(write);
  // Keep the queue alive even if an insert rejects so later enqueues proceed.
  eventInsertTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// ---------------------------------------------------------------------------
// Ordered webhook delivery queue (#682)
// ---------------------------------------------------------------------------
// Deliveries used to be fired and forgotten per poll. A slow delivery for
// ledgers N..M could still be running when the next poll delivered M+1..K, so
// subscribers saw later events first. All delivery runs now chain onto one
// promise tail, so a range is fully delivered before the next one starts.
let webhookDeliveryTail: Promise<void> = Promise.resolve();

/** Reset the webhook delivery queue (used by tests). */
export function resetWebhookDeliveryQueueForTests(): void {
  webhookDeliveryTail = Promise.resolve();
}

/** Await all queued webhook deliveries (used by tests). */
export function flushWebhookDeliveryQueueForTests(): Promise<void> {
  return webhookDeliveryTail;
}

/**
 * Queue delivery of `[startLedger, endLedger]` behind every earlier range.
 * A failed run is logged and does not stall later ranges. The returned
 * promise settles when this range's delivery has finished; it never rejects.
 */
export function enqueueWebhookDelivery(
  startLedger: number,
  endLedger: number,
  contractIds?: string[],
): Promise<void> {
  const run = webhookDeliveryTail
    .then(() => deliverWebhooks(startLedger, endLedger, contractIds))
    .then(
      () => undefined,
      (err) => {
        logger.error("Error delivering webhooks", {
          error: formatError(err),
          startLedger,
          endLedger,
          contractIds,
        });
      },
    );
  webhookDeliveryTail = run;
  return run;
}

/**
 * Poll events for all active contract IDs stored in monitored_contracts (#85).
 * All events fetched in a single poll are written atomically together with the
 * ledger pointer update (#84) – so a mid-poll crash cannot advance the pointer
 * without committing the accompanying events.
 *
 * Returns whether the network showed activity (a new ledger closed since the
 * last poll). The caller uses this to drive the dynamic polling interval
 * (see nextPollIntervalMs()) – NOTE this only affects how *often* we poll,
 * never *what* gets written. Duplicate prevention itself is guaranteed by the
 * UNIQUE(contract_id, ledger_sequence, event_type) constraint + INSERT OR
 * IGNORE in db.ts, and every poll always resumes from the last committed
 * ledger pointer (lastLedger + 1) regardless of how much time has passed
 * since the previous poll. So a longer interval can only delay *when* an
 * event is detected – it cannot cause an event to be missed, double-counted,
 * or processed out of order.
 */
/**
 * Pull the oldest retained ledger out of a retention error or response.
 * Soroban RPC rejects a startLedger older than its window with an
 * invalid-params error naming the oldest ledger; the number may also ride
 * along as a property on the error/response object.
 */
export function extractOldestLedger(source: unknown): number | undefined {
  if (typeof source === "number" && Number.isInteger(source) && source > 0) {
    return source;
  }
  if (source && typeof source === "object") {
    const obj = source as Record<string, unknown>;
    for (const key of ["oldestLedger", "oldest_ledger", "oldest"]) {
      const v = obj[key];
      if (typeof v === "number" && Number.isInteger(v) && v > 0) return v;
      if (typeof v === "string" && /^\d+$/.test(v)) return parseInt(v, 10);
    }
    const nested = (obj as Record<string, unknown>).data ?? (obj as Record<string, unknown>).response;
    if (nested && nested !== source) {
      const fromNested = extractOldestLedger(nested);
      if (fromNested !== undefined) return fromNested;
    }
  }
  if (source instanceof Error) {
    const m = source.message.match(/oldest[^0-9]{0,20}(\d+)/i);
    if (m) return parseInt(m[1], 10);
    // stellar-rpc: "startLedger must be within the ledger range: 7 - 33".
    const range = source.message.match(/ledger range:?\s*(\d+)\s*-\s*\d+/i);
    if (range) return parseInt(range[1], 10);
  }
  return undefined;
}

/**
 * Poll-cycle generation (#954). The watchdog abandons a cycle that overruns
 * its deadline and the loop starts the next one, but the abandoned
 * pollEvents() keeps running in the background. It checks this counter after
 * each RPC response and before writing, so it stops instead of racing the
 * newer cycle on events, ledger pointers and webhook delivery.
 */
let pollCycleGeneration = 0;

/** Thrown inside pollEvents() when its cycle was abandoned by the watchdog. */
class AbandonedPollCycleError extends Error {
  constructor() {
    super("Poll cycle was abandoned by the watchdog; stopping before writing");
    this.name = "AbandonedPollCycleError";
  }
}

export async function pollEvents(): Promise<boolean> {
  const generation = pollCycleGeneration;
  const ensureCurrentCycle = (): void => {
    if (generation !== pollCycleGeneration) throw new AbandonedPollCycleError();
  };
  const pollStartedAt = performance.now();
  const pollStart = performance.now();

  // --- Alerting: stall detection before polling (#253, #271) ---
  // Reads only in-memory monitor state, so it is safe outside the try.
  const lastSuccessAt = failureMonitor.getLastSuccessfulAt();
  let stallWindow: StallWindow | null = null;

  if (lastSuccessAt) {
    const elapsedMsSinceLastSuccess = Date.now() - lastSuccessAt;
    // Prefer an explicitly configured stall threshold; otherwise follow the
    // failure monitor's own (possibly test-injected) threshold.
    const stallThresholdMs =
      process.env.INDEXER_RUNNER_STALL_THRESHOLD_MS ||
      process.env.POLLER_STALL_THRESHOLD_MS
        ? config.indexerRunnerStallThresholdMs
        : failureMonitor.stallThresholdMs;
    stallWindow = { elapsedMsSinceLastSuccess, stallThresholdMs };

    if (elapsedMsSinceLastSuccess > stallThresholdMs) {
      logger.warn("Poller stall detected – no successful poll for threshold period", {
        elapsedMs: elapsedMsSinceLastSuccess,
        stallThresholdMs,
        consecutiveFailures: failureMonitor.getConsecutiveFailures(),
      });
      sendOpsAlert({
        severity: "critical",
        title: "Poller stall detected",
        details: {
          elapsedMs: elapsedMsSinceLastSuccess,
          stallThresholdMs,
          consecutiveFailures: failureMonitor.getConsecutiveFailures(),
        },
      });
    }
  }

  try {
    // --- Resolve active contract IDs from the DB (#85, #689) ---
    // These SQLite reads/writes must live inside the try: a SQLITE_BUSY,
    // locked, corrupt, or full-disk DB would otherwise reject outside any
    // catch, surface as an unhandled rejection, and crash the process.
    // The escrow factory (#660): index it so its `created` events register
    // each new escrow contract.
    const factoryContractId = process.env.FACTORY_CONTRACT_ID;
    if (factoryContractId && !getActiveContractIds().includes(factoryContractId)) {
      registerContract(factoryContractId, "factory");
    }

    // The legacy single CONTRACT_ID env var keeps existing deployments working
    // without a DB seed step, and stays indexed when FACTORY_CONTRACT_ID is
    // added alongside it. Only register it when the DB has never seen it, so a
    // contract an admin deactivated stays deactivated.
    const legacyContractId = config.contractId;
    if (
      legacyContractId &&
      !getAllContracts().some((c) => c.contract_id === legacyContractId)
    ) {
      registerContract(legacyContractId, "default");
    }

    const contractIds: string[] = getActiveContractIds();

    if (contractIds.length === 0) {
      logger.debug("No CONTRACT_IDs configured – skipping indexer poll");
      return false;
    }
    // Validate the schema before ingesting events – a stale schema must not
    // silently accept rows for unknown contract topics (#282, #687).
    verifySchemaUpToDate();

    if (FAILOVER_ENABLED && !failoverNodeSelected) await selectRpcNode();

    // LEDGER_RANGE_START/END are handled once at startup by
    // runConfiguredHistoricalBackfill(), not here (#675).
    const currentLedger = (await rpcClient.getLatestLedger()).sequence;

    // --- Group contracts by their per-contract ledger pointer (#720) ---
    // Contracts sharing a pointer are polled together in one getEvents call.
    // A newly registered contract starts from its start_ledger and catches up
    // separately until it joins the main group. The global pointer remains as
    // the default for legacy single-contract setups.
    // contractIds were resolved (with the CONTRACT_ID fallback) above, so
    // every active contract has a row here.
    const contracts = getActiveContractsWithPointers();

    // Group contracts by the ledger they are indexed up to, so each group
    // makes one getEvents call.
    const groups = new Map<number, string[]>();
    for (const { contractId, lastLedgerSequence } of contracts) {
      const group = groups.get(lastLedgerSequence) ?? [];
      group.push(contractId);
      groups.set(lastLedgerSequence, group);
    }

    // #893: start with the lag at each group's pointer (covers caught-up and
    // skipped groups), then keep the worst lag left by page limits/clamping.
    let observedLedgerLag = 0;
    for (const pointer of groups.keys()) {
      observedLedgerLag = Math.max(observedLedgerLag, currentLedger - pointer);
    }

    let totalEvents = 0;
    // Webhooks must cover the earliest ledger any group fetched from, so a
    // catching-up contract's backfilled events are delivered too.
    let minStartLedger = Number.POSITIVE_INFINITY;
    const diagnosticsBatch: EventRow[] = [];
    let anyGroupPolled = false;

    // Safety valve so one poll cycle can never page forever (#608).
    const maxPagesPerPoll = parseInt(
      process.env.POLLER_MAX_PAGES_PER_POLL || "20",
      10,
    );
    const pageLimit = 100;

    const polledGroupDeliveries: Array<{
      startLedger: number;
      endLedger: number;
      contractIds: string[];
    }> = [];

    for (const [pointer, groupContractIds] of groups) {
      if (currentLedger <= pointer) continue;
      anyGroupPolled = true;

      const activeGroupContracts = [...groupContractIds];
      let startLedger = pointer + 1;
      minStartLedger = Math.min(minStartLedger, startLedger);

      logger.info("Polling events for contract group", {
        startLedger,
        currentLedger,
        contractCount: groupContractIds.length,
      });

      // Fetch one page, transparently clamping past the RPC retention window.
      // When the requested start is older than the oldest retained ledger the
      // RPC rejects with invalid-params naming the oldest ledger; we log the
      // gap, record it for operators, and retry once from the oldest ledger
      // (#609). Normal polls with no gap take the fast path untouched.
      const fetchPageRetentionAware = async (
        pageStart: number,
        cursorValue: string | undefined,
      ): Promise<Api.GetEventsResponse> => {
        try {
          // All RPC calls share RpcPollerClient's single retry policy, which
          // backs off on timeouts, resets, 429s (honouring Retry-After) and
          // 5xx (#688).
          return await rpcClient.getEvents(
            buildGetEventsRequest({
              startLedger: pageStart,
              contractIds: groupContractIds,
              limit: pageLimit,
              ...(cursorValue ? { cursor: cursorValue } : {}),
            }),
          );
        } catch (err) {
          const oldest = extractOldestLedger(err);
          if (oldest !== undefined && pageStart < oldest && !cursorValue) {
            logger.warn(
              "Poller start ledger is outside RPC retention window – clamping",
              {
                from: pageStart,
                to: oldest,
                skippedFrom: pageStart,
                skippedTo: oldest - 1,
              },
            );
            if (oldest - 1 >= pageStart) {
              recordSkippedLedgerRange(pageStart, oldest - 1);
            }
            sendOpsAlert({
              severity: "warning",
              title: "Ledger range skipped outside RPC retention window",
              details: {
                skippedFrom: pageStart,
                skippedTo: oldest - 1,
                resumedAt: oldest,
              },
            });
            startLedger = oldest;
            minStartLedger = Math.min(minStartLedger, startLedger);
            return await rpcClient.getEvents(
              buildGetEventsRequest({
                startLedger: oldest,
                contractIds: groupContractIds,
                limit: pageLimit,
              }),
            );
          }
          throw err;
        }
      };

      // Follow the RPC cursor until a short page arrives so ledgers holding
      // more than one page of events are fully collected (#608). Progress is
      // persisted after every page: each page commits its rows and advances
      // the ledger pointer before the next page is requested, so a failure
      // on page N leaves pages 1..N-1 stored and the pointer at the last
      // ledger fully stored. INSERT OR IGNORE + UNIQUE(event_id) keeps a
      // retried cycle idempotent.
      let cursor: string | undefined;
      let lastStoredLedger = pointer;
      for (let page = 0; page < maxPagesPerPoll; page++) {
        const events = await fetchPageRetentionAware(startLedger, cursor);
        ensureCurrentCycle();

        const pageEvents: Api.EventResponse[] = events.events ?? [];
        // Build the batch to be written atomically (#84)
        // Decode per event so one bad event cannot block the page (#658).
        const batch: EventRow[] = decodeEventsIsolated(pageEvents, groupContractIds[0]);

        // Register escrow contracts created by the factory (#660) so the next
        // poll indexes them, and fetch the new contract's first page now so a
        // job created this cycle is visible without waiting a poll interval.
        let childEventCount = 0;
        for (const ev of [...batch]) {
          if (ev.eventType.toLowerCase() !== "created") continue;
          let childContractId: string | null = null;
          try {
            const data = JSON.parse(ev.dataJson) as Record<string, unknown>;
            // escrow-factory's EscrowCreatedEvent names it `escrow`; the
            // other keys are kept for older event shapes.
            childContractId =
              (typeof data.escrow === "string" ? data.escrow : null) ||
              (typeof data.contract_id === "string" ? data.contract_id : null) ||
              (typeof data.contractId === "string" ? data.contractId : null) ||
              (typeof data.address === "string" ? data.address : null) ||
              (typeof data.child === "string" ? data.child : null);
          } catch {
            // Ignore parse errors on dataJson
          }
          if (!childContractId) continue;

          logger.info("Factory created new escrow child contract", {
            childContractId,
            ledgerSequence: ev.ledgerSequence,
          });
          registerContract(childContractId, "escrow_child", ev.ledgerSequence);
          if (!activeGroupContracts.includes(childContractId)) {
            activeGroupContracts.push(childContractId);
          }

          try {
            const childEvents = await rpcClient.getEvents(
              buildGetEventsRequest({
                startLedger: ev.ledgerSequence,
                contractIds: [childContractId],
                limit: pageLimit,
              }),
            );
            ensureCurrentCycle();
            const childPage: Api.EventResponse[] = childEvents.events ?? [];
            const childBatch: EventRow[] = decodeEventsIsolated(
              childPage,
              childContractId as string,
            );
            batch.push(...childBatch);
            childEventCount += childBatch.length;
            // A full page may not be the end: only jump the child's pointer to
            // the chain head when the page ran short, else to its last event.
            const childLedger =
              childPage.length < pageLimit
                ? currentLedger
                : Math.max(
                    ...childPage.map((e: Api.EventResponse) => Number(e.ledger) || ev.ledgerSequence)
                  );
            updateContractPointer(childContractId, childLedger);
          } catch (childErr) {
            if (childErr instanceof AbandonedPollCycleError) throw childErr;
            logger.warn("Failed immediate poll for new child contract, will catch up next cycle", {
              childContractId,
              error: formatError(childErr),
            });
          }
        }

        const pageMaxLedger =
          pageEvents.length > 0
            ? Math.max(...pageEvents.map((e: Api.EventResponse) => Number(e.ledger) || startLedger))
            : lastStoredLedger;
        const nextCursor = events.cursor as string | undefined;
        const isLastPage =
          pageEvents.length < pageLimit || !nextCursor;

        // Only advance the pointer to the ledger of the last event actually
        // processed, or to the RPC's latest ledger once the final page ran
        // short and there is nothing left to collect.
        const newLedger = isLastPage
          ? (events.latestLedger ?? currentLedger)
          : pageMaxLedger;

        // Persist the page and advance both pointers atomically per page.
        // Called even with an empty batch so the global pointer advances.
        ensureCurrentCycle();
        await enqueueEventInsert(batch, newLedger);

        // Advance each contract in the group to the stored ledger (#720).
        for (const contractId of groupContractIds) {
          updateContractPointer(contractId, newLedger);
        }

        totalEvents += pageEvents.length + childEventCount;
        diagnosticsBatch.push(...batch);
        lastStoredLedger = newLedger;
        observedLedgerLag = Math.max(observedLedgerLag, currentLedger - lastStoredLedger);
        if (isLastPage) break;
        cursor = nextCursor;
      }

      if (lastStoredLedger >= startLedger) {
        polledGroupDeliveries.push({
          startLedger,
          endLedger: lastStoredLedger,
          contractIds: activeGroupContracts,
        });
      }
    }

    // Record success for any poll that completes without throwing, even idle cycles.
    ensureCurrentCycle();
    const totalElapsed = performance.now() - pollStart;
    failureMonitor.recordSuccess();
    lastObservedLedgerLag = Math.max(0, observedLedgerLag);
    await recordActiveNodeSuccess();

    // --- Dynamic poller throttling ---
    adjustPollerInterval(totalEvents);
    adjustIndexerRunnerPollInterval(totalEvents);

    const sawActivity = anyGroupPolled;
    currentPollIntervalMs = nextPollIntervalMs(currentPollIntervalMs, sawActivity);

    logger.info("Processed indexer poll", {
      eventCount: totalEvents,
      upToLedger: currentLedger,
      elapsedMs: Math.round(totalElapsed),
      pollIntervalMs: currentPollIntervalMs,
    });

    if (anyGroupPolled) {
      logPollDiagnostics(
        performance.now() - pollStartedAt,
        diagnosticsBatch,
        stallWindow,
      );

      // Not awaited: polling keeps its cadence, but deliveries stay in ledger
      // order behind any slower earlier range (#682).
      // Deliver webhooks scoped per polled contract group (#885).
      if (polledGroupDeliveries.length > 0) {
        for (const delivery of polledGroupDeliveries) {
          void enqueueWebhookDelivery(
            delivery.startLedger,
            delivery.endLedger,
            delivery.contractIds,
          );
          // Email notifications run on their own queue (#1044) so a slow SMTP
          // server never blocks indexing or webhook delivery.
          void enqueueEmailNotifications(
            delivery.startLedger,
            delivery.endLedger,
            delivery.contractIds,
          );
        }
      } else if (Number.isFinite(minStartLedger)) {
        void enqueueWebhookDelivery(minStartLedger, currentLedger);
        void enqueueEmailNotifications(minStartLedger, currentLedger);
      }
    }

    if (!anyGroupPolled) {
      return false;
    }

    return true;
  } catch (err) {
    // The watchdog already recorded this cycle's failure, and a newer cycle
    // owns the pointers and interval now.
    if (err instanceof AbandonedPollCycleError) {
      logger.warn("Abandoned poll cycle stopped before writing", { generation });
      return false;
    }
    const totalElapsed = performance.now() - pollStart;
    const errorMessage = redactUrlsInText(formatError(err));
    const consecutiveFailures = failureMonitor.recordFailure("poll", {
      error: errorMessage,
      operation: "poll_events",
    });

    logger.error("Error polling events", {
      error: errorMessage,
      consecutiveFailures,
      elapsedMs: Math.round(totalElapsed),
    });

    // Keep legacy poller alert message for existing #271 tests
    if (
      failureMonitor.getConsecutiveFailures() >=
      failureMonitor.getFailureThreshold()
    ) {
      logger.error("Poller alert: consecutive failure threshold exceeded", {
        consecutiveFailures: failureMonitor.getConsecutiveFailures(),
        threshold: failureMonitor.getFailureThreshold(),
        lastSuccessAt: failureMonitor.getLastSuccessfulAt(),
      });
      sendOpsAlert({
        severity: "critical",
        title: "Poller alert: consecutive failure threshold exceeded",
        details: {
          consecutiveFailures: failureMonitor.getConsecutiveFailures(),
          threshold: failureMonitor.getFailureThreshold(),
          lastSuccessAt: failureMonitor.getLastSuccessfulAt(),
        },
      });
      captureError(err, {
        tags: {
          source: "poller",
          operation: "poll_events",
          consecutiveFailures: failureMonitor.getConsecutiveFailures(),
        },
      });
    }

    await recordActiveNodeFailure(err);

    // A failed poll advanced nothing, so report no progress to the throttler.
    adjustPollerInterval(0);
    adjustIndexerRunnerPollInterval(0);
    currentPollIntervalMs = nextPollIntervalMs(currentPollIntervalMs, false);
    return false;
  }
}

let pollerTimeout: NodeJS.Timeout | null = null;
let pollerRunning = false;

/**
 * Deadline for a single poll cycle (#954). Five RPC timeouts is enough for a
 * getEvents → backfill → verification sequence, while still bounding a hung
 * connection that the transport timeout did not abort (half-open TCP, stuck
 * load balancer).
 */
export const POLL_CYCLE_WATCHDOG_FACTOR = 5;

export function pollCycleWatchdogMs(): number {
  return Math.max(config.rpcTimeoutMs * POLL_CYCLE_WATCHDOG_FACTOR, 1_000);
}

/**
 * Reject if `work` has not settled by the cycle deadline. The timer is
 * unref'd so it never keeps the process (or a Jest worker) alive on its own,
 * and is always cleared on settlement.
 */
export function withPollCycleWatchdog<T>(
  work: Promise<T>,
  timeoutMs: number = pollCycleWatchdogMs()
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Poll cycle exceeded ${timeoutMs}ms watchdog deadline`));
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([work, deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * One poll cycle (#689); pollEvents() applies the interval adjustment.
 *
 * Never rejects: `pollEvents` already converts failures to a `false`
 * return, but a defensive catch keeps the loop alive even if a future code
 * path throws outside that contract (or rejects the interval update).
 */
/** The cycle currently running, so stopPoller() can wait for it (#870). */
let activeCycle: Promise<void> | null = null;

function runPollCycle(): Promise<void> {
  const cycle = runPollCycleUnsafe();
  activeCycle = cycle;
  return cycle.finally(() => {
    if (activeCycle === cycle) activeCycle = null;
  });
}

async function runPollCycleUnsafe(): Promise<void> {
  try {
    // pollEvents() adjusts the interval itself, so the logged and scheduled
    // delays match (#639). The watchdog bounds a hung RPC that never settles.
    await withPollCycleWatchdog(pollEvents());
  } catch (err) {
    // Abandon the overrunning cycle: if it ever resumes it stops before
    // writing, so it cannot race the next cycle (#954).
    pollCycleGeneration++;
    const consecutiveFailures = failureMonitor.recordFailure("poll", {
      error: formatError(err),
      operation: "run_poll_cycle",
    });
    logger.error("Poll cycle escaped pollEvents catch – recording failure", {
      error: formatError(err),
      consecutiveFailures,
    });
    if (failureMonitor.getConsecutiveFailures() >= failureMonitor.getFailureThreshold()) {
      captureError(err, {
        tags: {
          source: "poller",
          operation: "run_poll_cycle",
          consecutiveFailures,
        },
      });
    }
  }
}

async function pollLoop() {
  if (!pollerRunning) return;
  await runPollCycle();
  if (!pollerRunning) return;
  pollerTimeout = setTimeout(pollLoop, currentPollIntervalMs);
  // A pending poll must never keep a process or Jest worker alive (#951).
  pollerTimeout.unref?.();
}

let startupCycle: Promise<void> | null = null;

export function startPoller() {
  if (pollerRunning) return;

  // Migration verification hook: fail-fast on startup if the database schema is
  // out of sync, so the indexer cannot start against a stale schema (#255).
  assertSchemaValid();

  pollerRunning = true;
  currentPollIntervalMs = POLL_INTERVAL_MIN_MS;
  logger.info("Starting event indexer poller", {
    intervalMs: currentPollIntervalMs,
  });

  // Any configured historical window is imported once first (#675); the live
  // cycle then runs immediately and the loop is scheduled off its outcome so
  // the very first idle poll already widens the wait. A rejection handler
  // keeps an unexpected throw from becoming an unhandled rejection (#689).
  const firstCycle = resolveConfiguredBackfillRange()
    ? runConfiguredHistoricalBackfill().then(() =>
        pollerRunning ? runPollCycle() : undefined,
      )
    : runPollCycle();
  startupCycle = firstCycle.then(
    () => undefined,
    () => undefined,
  );
  void firstCycle
    .catch((err) => {
      logger.error("Initial poll cycle failed", {
        error: formatError(err),
      });
    })
    .then(() => {
      if (pollerRunning) {
        pollerTimeout = setTimeout(pollLoop, currentPollIntervalMs);
        pollerTimeout.unref?.();
      }
    });

  // Wire in the SQLite maintenance scheduler.
  startMaintenanceScheduler();
}

/**
 * Stop scheduling new cycles. The returned promise resolves once the in-flight
 * cycle and the event-insert and webhook-delivery queues have settled, so
 * shutdown can close SQLite safely afterwards (#870).
 */
export async function stopPoller(): Promise<void> {
  pollerRunning = false;
  if (pollerTimeout) {
    clearTimeout(pollerTimeout);
    pollerTimeout = null;
  }
  resetPollerThrottleState();
  currentPollIntervalMs = POLL_INTERVAL_MIN_MS;
  stopMaintenanceScheduler();

  await startupCycle;
  await activeCycle;
  startupCycle = null;
  // Writes and deliveries enqueued by the finished cycle.
  await eventInsertTail;
  await webhookDeliveryTail;
}

// ---------------------------------------------------------------------------
// SQLite maintenance scheduler (Issue 3)
// ---------------------------------------------------------------------------
// Runs PRAGMA wal_checkpoint(TRUNCATE) and PRAGMA optimize on a configurable
// interval (default 6 hours). Skips execution while a vacuum write-lock is
// active. Only prunes old events when EVENT_RETENTION_DAYS is explicitly set.

/** Default maintenance interval: 6 hours in ms. */
export const DEFAULT_DB_MAINTENANCE_INTERVAL_MS = 21_600_000;

let maintenanceTimeout: NodeJS.Timeout | null = null;

/** Pages reclaimed per `PRAGMA incremental_vacuum` step. */
const INCREMENTAL_VACUUM_PAGES_PER_STEP = 1_000;
/** Upper bound on incremental-vacuum steps per maintenance cycle. */
const INCREMENTAL_VACUUM_MAX_STEPS = 1_000;

/**
 * Reclaim free pages with `PRAGMA incremental_vacuum` in small steps, yielding
 * to the event loop between steps so HTTP, the poller and the webhook queue
 * keep running (#871). A full `VACUUM` rewrites the whole file synchronously
 * and is never run from the maintenance cycle. On databases created before
 * `auto_vacuum = INCREMENTAL` was enabled this is a no-op.
 */
function runIncrementalVacuum(db: Database.Database, step = 0, startedAt = Date.now()): void {
  try {
    const free = db.pragma("freelist_count", { simple: true }) as number;
    if (free <= 0 || step >= INCREMENTAL_VACUUM_MAX_STEPS) {
      logger.info("SQLite maintenance: incremental vacuum complete", {
        steps: step,
        remainingFreePages: free,
        durationMs: Date.now() - startedAt,
      });
      return;
    }
    db.pragma(`incremental_vacuum(${INCREMENTAL_VACUUM_PAGES_PER_STEP})`);
  } catch (err) {
    logger.error("SQLite maintenance: incremental vacuum failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  setImmediate(() => runIncrementalVacuum(db, step + 1, startedAt));
}

/**
 * Execute one SQLite maintenance cycle:
 *   1. Skip (reschedule) when `isVacuumLocked()` is true so we never overlap
 *      with an active vacuum write batch.
 *   2. Run `PRAGMA wal_checkpoint(TRUNCATE)` to flush the WAL file and free
 *      disk space accumulated since the last checkpoint.
 *   3. Run `PRAGMA optimize` to update internal query-planner statistics.
 *   4. Prune delivered webhook_deliveries rows older than
 *      `WEBHOOK_DELIVERY_RETENTION_DAYS` (default 7) and dead rows older than
 *      90 days; retryable `failed` rows are kept (#940).
 *   5. If `EVENT_RETENTION_DAYS` is explicitly set in the environment, prune
 *      events older than that many days and then reclaim space with a
 *      stepped `PRAGMA incremental_vacuum` (never a full `VACUUM`, #871).
 *
 * Errors are caught and logged so a maintenance failure never crashes the
 * poller.
 */
export function runMaintenanceCycle(): void {
  if (isVacuumLocked()) {
    logger.debug("SQLite maintenance skipped – vacuum lock is active");
    return;
  }

  const db = getDb();

  try {
    const startedAt = Date.now();
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.pragma("optimize");
    logger.info("SQLite maintenance completed", {
      operation: "wal_checkpoint+optimize",
      durationMs: Date.now() - startedAt,
    });
  } catch (err) {
    logger.error("SQLite maintenance failed (wal_checkpoint/optimize)", {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  try {
    const pruned = pruneWebhookDeliveries(config.webhookDeliveryRetentionDays);
    logger.info("SQLite maintenance: pruned webhook deliveries", pruned);
  } catch (err) {
    logger.error("SQLite maintenance: webhook delivery prune failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Reconciliation results retention (#925). Runs unconditionally; default 14 days.
  try {
    const retentionDays = config.reconciliationRetentionDays;
    const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400;
    const result = getDb()
      .prepare("DELETE FROM reconciliation_results WHERE checked_at < ?")
      .run(cutoff);
    if (result.changes > 0) {
      logger.info("SQLite maintenance: pruned reconciliation results", {
        retentionDays,
        deleted: result.changes,
      });
    }
  } catch (err) {
    logger.error("SQLite maintenance: reconciliation retention pruning failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Prune audit log entries older than one year (#928)
  try {
    const prunedAuditLogs = pruneOldAuditLogs(db);
    if (prunedAuditLogs > 0) {
      logger.info("SQLite maintenance: pruned old audit logs", { pruned: prunedAuditLogs });
    }
  } catch (err) {
    logger.error("SQLite maintenance: audit log prune failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Expired job draft pruning (#881) – runs independently of EVENT_RETENTION_DAYS.
  try {
    const nowIso = new Date().toISOString();
    const result = db
      .prepare("DELETE FROM job_drafts WHERE expires_at IS NOT NULL AND expires_at < ?")
      .run(nowIso);
    logger.info("SQLite maintenance: deleted expired job drafts", {
      count: result.changes,
      cutoff: nowIso,
    });
  } catch (err) {
    logger.error("SQLite maintenance: failed to delete expired job drafts", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Auto-release reminder emails (#1161). Fire-and-forget; never blocks maintenance.
  void sendDueAutoReleaseReminders().catch((err) => {
    logger.error("SQLite maintenance: auto-release reminders failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  });

  // Retention pruning – only when EVENT_RETENTION_DAYS is explicitly configured.
  const retentionRaw = process.env.EVENT_RETENTION_DAYS;
  if (retentionRaw !== undefined && retentionRaw.trim() !== "") {
    const retentionDays = parseInt(retentionRaw, 10);
    if (!Number.isInteger(retentionDays) || retentionDays <= 0) {
      logger.warn("SQLite maintenance: invalid EVENT_RETENTION_DAYS – skipping pruning", {
        received: retentionRaw,
      });
      return;
    }
    try {
      const startedAt = Date.now();
      const pruned = pruneOldEvents(db, retentionDays);
      logger.info("SQLite maintenance: pruned old events", {
        retentionDays,
        pruned,
        durationMs: Date.now() - startedAt,
      });
      runIncrementalVacuum(db);
    } catch (err) {
      logger.error("SQLite maintenance: retention prune failed", {
        error: err instanceof Error ? err.message : String(err),
        retentionDays,
      });
    }
  }
}

function readMaintenanceIntervalMs(): number {
  const ms = parseInt(
    process.env.DB_MAINTENANCE_INTERVAL_MS ?? String(DEFAULT_DB_MAINTENANCE_INTERVAL_MS),
    10,
  );
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_DB_MAINTENANCE_INTERVAL_MS;
}

function scheduleNextMaintenance(delayMs: number): void {
  maintenanceTimeout = setTimeout(() => {
    runMaintenanceCycle();
    scheduleNextMaintenance(readMaintenanceIntervalMs());
  }, delayMs);
  // The maintenance interval is hours; it must not hold a worker open (#951).
  maintenanceTimeout.unref?.();
}

/**
 * Start the maintenance scheduler. Nothing runs at startup (#871): the first
 * cycle fires after one interval plus up to 10% jitter, so restarts and
 * deploys don't all trigger maintenance at once.
 */
export function startMaintenanceScheduler(): void {
  if (maintenanceTimeout !== null) return; // already running

  const intervalMs = readMaintenanceIntervalMs();
  const jitterMs = Math.floor(Math.random() * intervalMs * 0.1);
  scheduleNextMaintenance(intervalMs + jitterMs);

  logger.info("SQLite maintenance scheduler started", {
    intervalMs,
    firstRunInMs: intervalMs + jitterMs,
    retentionPruningEnabled: process.env.EVENT_RETENTION_DAYS !== undefined,
  });
}

/** Stop the maintenance scheduler. */
export function stopMaintenanceScheduler(): void {
  if (maintenanceTimeout) {
    clearTimeout(maintenanceTimeout);
    maintenanceTimeout = null;
  }
}
