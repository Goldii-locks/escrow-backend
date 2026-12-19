import { Router } from "express";
import { randomUUID } from "crypto";
import { requireAdmin } from "../middleware/adminAuth.js";
import { auditAction } from "../middleware/audit.js";
import {
  getIndexerStatusData,
  getSubscriptionById,
  rotateSigningSecret,
  listWebhookSubscriptions,
  getAdminJobs,
  getAdminOverview,
} from "../indexer/db.js";
import { getIndexerUptimeSeconds } from "../indexer/status.js";
import { getLatestReconciliationResults } from "../indexer/reconciliation.js";
import {
  DELIVERY_STATUSES,
  getDeadDeliveries,
  getSubscriptionDeliveries,
  getFailedDeliveryCount,
  replayWebhookDeliveries,
} from "../indexer/webhook-delivery.js";
import {
  fetchHistoricalEvents,
  getConsecutiveFailures,
  getCurrentPollIntervalMs,
  getLastSuccessfulPollAt,
  getLatestLedgerSequence,
  validateHistoricalRange,
  type HistoricalImportResult,
} from "../indexer/poller.js";

import { z } from "zod";
import { contractIdSchema } from "../schemas/jobs.js";
import { validate, type RequestWithValidatedQuery } from "../middleware/validate.js";
import {
  getAllContracts,
  registerContract,
  deregisterContract,
  getAdminAuditLogs,
  listAdminAuditLogs,
} from "../indexer/db.js";
import { sendError, sendSuccess } from "../utils/api-response.js";
import logger from "../utils/logger.js";
import { formatError } from "../utils/format-error.js";
import { redactWebhookUrl } from "../utils/log-redaction.js";
import { collectIndexerMetrics } from "../indexer/indexer_metrics_collector.js";
import { sendOpsAlert } from "../utils/ops-alerts.js";

const router = Router();

router.use(requireAdmin);

type BackfillJob = HistoricalImportResult & {
  jobId: string;
  status: "running" | "done" | "failed";
  startLedger: number;
  endLedger: number;
  contractId?: string;
  error?: string;
};

let backfillJob: BackfillJob | null = null;
let backfillStarting = false;

const backfillBodySchema = z
  .object({
    startLedger: z.number().int().positive(),
    endLedger: z.number().int().positive(),
    contractId: contractIdSchema.optional(),
  })
  .refine((d) => d.endLedger >= d.startLedger, {
    message: "endLedger must be greater than or equal to startLedger",
  });

router.post("/backfill", validate(backfillBodySchema, "body"), async (req, res) => {
  auditAction(req, res, "backfill", () => (req.body?.contractId as string) || "all", () => req.body);
  const { startLedger, endLedger, contractId } = req.body as {
    startLedger: number;
    endLedger: number;
    contractId?: string;
  };

  if (backfillStarting || backfillJob?.status === "running") {
    return sendError(res, 409, "A backfill is already running");
  }

  backfillStarting = true;
  try {
    const chainHead = await getLatestLedgerSequence();
    const validation = validateHistoricalRange(startLedger, endLedger, chainHead);
    if (!validation.valid) {
      return sendError(res, 400, validation.error ?? "Invalid ledger range");
    }

    const job: BackfillJob = {
      jobId: randomUUID(),
      status: "running",
      startLedger,
      endLedger,
      ...(contractId !== undefined ? { contractId } : {}),
      eventsFound: 0,
      eventsImported: 0,
    };
    backfillJob = job;

    void fetchHistoricalEvents(startLedger, endLedger, job.contractId, (progress) => {
      if (backfillJob?.jobId === job.jobId) {
        backfillJob = { ...backfillJob, ...progress };
      }
    }).then(
      (result) => {
        if (backfillJob?.jobId === job.jobId) {
          backfillJob = { ...job, ...result, status: "done" };
        }
      },
      (err: unknown) => {
        const error = formatError(err);
        logger.error("Historical backfill failed", { jobId: job.jobId, error });
        sendOpsAlert({
          severity: "warning",
          title: "Historical backfill failed",
          details: {
            jobId: job.jobId,
            startLedger: job.startLedger,
            endLedger: job.endLedger,
            ...(job.contractId ? { contractId: job.contractId } : {}),
            error,
          },
          dedupKey: `backfill-failed:${job.jobId}`,
        });
        if (backfillJob?.jobId === job.jobId) {
          backfillJob = {
            ...backfillJob,
            status: "failed",
            error: error.slice(0, 500),
          };
        }
      },
    );

    return sendSuccess(res, job, { status: 202 });
  } catch {
    return sendError(res, 503, "Unable to validate backfill range");
  } finally {
    backfillStarting = false;
  }
});

router.get("/backfill", (_req, res) => {
  sendSuccess(res, backfillJob ?? { status: "idle" });
});

const registerContractBodySchema = z.object({
  contractId: contractIdSchema,
  label: z.string().optional(),
  startLedger: z.number().int().nonnegative().optional(),
});

const contractParamSchema = z.object({
  contractId: contractIdSchema,
});

const adminJobsQuerySchema = z.object({
  status: z.enum(["disputed", "active", "completed"]).optional(),
  cursor: z.string().trim().min(1).max(256).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(20),
});

const adminAuditLogQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z.string().trim().min(1).max(256).optional(),
  action: z.string().trim().min(1).max(128).optional(),
  target: z.string().trim().min(1).max(256).optional(),
  key_index: z.coerce.number().int().min(0).optional(),
  status: z.coerce.number().int().min(100).max(599).optional(),
  since: z.string().trim().min(1).max(64).optional(),
  until: z.string().trim().min(1).max(64).optional(),
});

router.get("/contracts", (_req, res) => {
  const contracts = getAllContracts().map((c) => ({
    contractId: c.contract_id,
    label: c.label,
    active: Boolean(c.active),
    registered_at: c.registered_at,
    lastLedgerSequence: c.last_ledger_sequence,
    startLedger: c.start_ledger,
  }));
  // Deprecated: top-level `contracts` is kept alongside `data` (#874).
  sendSuccess(res, contracts, { legacy: { contracts } });
});

router.post("/contracts", validate(registerContractBodySchema, "body"), (req, res) => {
  auditAction(req, res, "register_contract", () => req.body?.contractId, () => req.body);
  const { contractId, label, startLedger } = req.body as {
    contractId: string;
    label?: string;
    startLedger?: number;
  };
  registerContract(contractId, label, startLedger);
  const contract = {
    contractId,
    label: label ?? null,
    active: true,
    startLedger: startLedger ?? 0,
  };
  // Deprecated: top-level `message`/`contract` are kept alongside `data` (#874).
  sendSuccess(res, contract, {
    status: 201,
    legacy: { message: "Contract registered successfully", contract },
  });
});

router.delete("/contracts/:contractId", validate(contractParamSchema, "params"), (req, res) => {
  auditAction(req, res, "deregister_contract", () => req.params?.contractId, () => req.params);
  const { contractId } = req.params as { contractId: string };
  deregisterContract(contractId);
  // Deprecated: top-level `message`/`contractId` are kept alongside `data` (#874).
  sendSuccess(
    res,
    { contractId },
    { legacy: { message: "Contract deregistered successfully", contractId } },
  );
});

/**
 * ledgerLag (chain head - lastIndexedLedger) requires an RPC call, so cache it
 * for a few seconds to avoid hitting the RPC on every status refresh. Cache the
 * chain head (not the lag) so the lag reflects a changing lastIndexedLedger, and
 * cache failures too so an outage does not retry the RPC on every refresh.
 */
const LEDGER_LAG_CACHE_TTL_MS = 5000;
let ledgerLagCache: { chainHead: number | null; at: number } | null = null;

async function getLedgerLagCached(lastIndexedLedger: number): Promise<number | null> {
  const now = Date.now();
  if (ledgerLagCache && now - ledgerLagCache.at < LEDGER_LAG_CACHE_TTL_MS) {
    return ledgerLagCache.chainHead === null
      ? null
      : ledgerLagCache.chainHead - lastIndexedLedger;
  }
  try {
    const chainHead = await getLatestLedgerSequence();
    ledgerLagCache = { chainHead, at: now };
    return chainHead - lastIndexedLedger;
  } catch (err) {
    ledgerLagCache = { chainHead: null, at: now };
    logger.warn("Could not read chain head for indexer status", { error: formatError(err) });
    return null;
  }
}

router.get("/indexer-status", async (_req, res) => {
  const status = getIndexerStatusData();
  const ledgerLag = await getLedgerLagCached(status.lastIndexedLedger);
  sendSuccess(res, {
    lastIndexedLedger: status.lastIndexedLedger,
    totalEvents: status.totalEvents,
    uptimeSeconds: getIndexerUptimeSeconds(),
    lastEventAt: status.lastEventAt,
    eventsByType: status.eventsByType,
    skippedLedgerRange: status.skippedLedgerRange ?? null,
    undecodableEvents: status.undecodableEvents,
    reconciliation: getLatestReconciliationResults(),
    failedDeliveries: getFailedDeliveryCount(),
    deadDeliveries: getDeadDeliveries(),
    consecutiveFailures: getConsecutiveFailures(),
    lastSuccessfulPollAt: getLastSuccessfulPollAt(),
    pollIntervalMs: getCurrentPollIntervalMs(),
    ledgerLag,
  });
});

// GET /api/admin/webhook-subscriptions - webhook subscriptions, with optional
// filtering and keyset pagination (#1147). Webhook URLs are redacted (host +
// fingerprint) so secrets embedded in the path or query are never returned.
router.get("/webhook-subscriptions", (req, res) => {
  const rawStatus = typeof req.query.status === "string" ? req.query.status : "all";
  if (!["active", "disabled", "all"].includes(rawStatus)) {
    return sendError(res, 400, "status must be one of active, disabled, all");
  }
  const status = rawStatus as "active" | "disabled" | "all";
  const contractId =
    typeof req.query.contract_id === "string" && req.query.contract_id.trim()
      ? req.query.contract_id.trim()
      : undefined;
  const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    return sendError(res, 400, "limit must be an integer between 1 and 200");
  }
  const before = req.query.before === undefined ? undefined : Number(req.query.before);
  if (before !== undefined && (!Number.isInteger(before) || before < 1)) {
    return sendError(res, 400, "before must be a positive integer");
  }

  const redact = <T extends { webhook_url: string }>(
    rows: T[],
  ): (Omit<T, "webhook_url"> & { webhook_url: string })[] =>
    rows.map((row) => ({ ...row, webhook_url: redactWebhookUrl(row.webhook_url) }));

  const result = listWebhookSubscriptions({ status, contractId, limit, beforeId: before });
  const subscriptions = redact(result.subscriptions);
  // Keep active/disabled only behind the existing legacy mechanism until it is
  // removed, derived from the same single query result (#1147).
  const active = subscriptions.filter((row) => row.disabled_at == null);
  const disabled = subscriptions.filter((row) => row.disabled_at != null);
  const data = { subscriptions, nextCursor: result.nextCursor, active, disabled };
  // Deprecated: the same keys are kept at the top level alongside `data` (#874).
  sendSuccess(res, data, { legacy: data });
});

// POST /api/admin/webhook-subscriptions/:id/rotate-secret - replace the
// subscription's delivery signing secret and return the new one, once
// (#1140). This is also how subscriptions created before signing existed
// obtain their secret. The secret is never logged or audited.
router.post("/webhook-subscriptions/:id/rotate-secret", (req, res) => {
  const id = Number(req.params.id);
  const subscription = Number.isInteger(id) && id > 0 ? getSubscriptionById(id) : undefined;
  auditAction(req, res, "rotate_webhook_signing_secret", () => (subscription ? id : null), {});
  if (!subscription) {
    return sendError(res, 404, "Webhook subscription not found");
  }
  try {
    const signingSecret = rotateSigningSecret(id);
    sendSuccess(res, { subscription_id: id, signing_secret: signingSecret });
  } catch (err) {
    logger.error("Failed to rotate webhook signing secret", { error: formatError(err) });
    res.status(500).json({ success: false, error: "Internal server error" });
  }
});

// GET /api/admin/webhook-subscriptions/:id/deliveries - one subscription's
// delivery attempts, newest first, keyset-paginated on the delivery id (#941).
router.get("/webhook-subscriptions/:id/deliveries", (req, res) => {
  const id = Number(req.params.id);
  const subscription = Number.isInteger(id) && id > 0 ? getSubscriptionById(id) : undefined;
  if (!subscription) {
    return sendError(res, 404, "Webhook subscription not found");
  }

  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  if (status && !(DELIVERY_STATUSES as readonly string[]).includes(status)) {
    return sendError(res, 400, `status must be one of ${DELIVERY_STATUSES.join(", ")}`);
  }
  const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    return sendError(res, 400, "limit must be an integer between 1 and 200");
  }
  const before = req.query.before === undefined ? undefined : Number(req.query.before);
  if (before !== undefined && (!Number.isInteger(before) || before < 1)) {
    return sendError(res, 400, "before must be a positive integer");
  }

  try {
    // Fetch one extra row to know whether another page exists.
    const rows = getSubscriptionDeliveries(id, { status, limit: limit + 1, before });
    const deliveries = rows.slice(0, limit);
    const data = {
      subscription: {
        id: subscription.id,
        contract_id: subscription.contract_id,
        webhook_url: redactWebhookUrl(subscription.webhook_url),
        consecutive_failures: subscription.consecutive_failures,
        disabled_at: subscription.disabled_at,
        last_error: subscription.last_error,
      },
      deliveries,
      nextBefore: rows.length > limit ? deliveries[deliveries.length - 1].id : null,
    };
    // Deprecated: the same keys are kept at the top level alongside `data` (#874).
    sendSuccess(res, data, { legacy: data });
  } catch (err) {
    logger.error("Failed to list webhook deliveries", { error: formatError(err) });
    sendError(res, 500, "Internal server error");
  }
});

// POST /api/admin/webhook-deliveries/replay - reset dead (or matching)
// deliveries back to retryable, since otherwise the only recovery from a
// receiver outage of more than WEBHOOK_MAX_DELIVERY_ATTEMPTS/
// WEBHOOK_RETRY_MAX_AGE_DAYS is hand-editing SQLite (#857).
const replayDeliveriesBodySchema = z
  .object({
    ids: z.array(z.number().int().positive()).min(1).optional(),
    subscription_id: z.number().int().positive().optional(),
    status: z.literal("dead").optional(),
    since: z.number().int().nonnegative().optional(),
  })
  .refine(
    (body) =>
      (body.ids && body.ids.length > 0) ||
      body.subscription_id !== undefined ||
      body.status !== undefined ||
      body.since !== undefined,
    {
      message:
        "Provide either ids, or at least one filter field (subscription_id, status, since)",
    },
  );

router.post(
  "/webhook-deliveries/replay",
  validate(replayDeliveriesBodySchema, "body"),
  (req, res) => {
    auditAction(req, res, "replay_webhook_deliveries", () => {
      const body = req.body as { ids?: number[]; subscription_id?: number; status?: string; since?: number };
      return body.subscription_id ?? body.status ?? (body.ids ? body.ids.join(",") : null);
    }, () => req.body);
    const { ids, subscription_id, status, since } = req.body as {
      ids?: number[];
      subscription_id?: number;
      status?: "dead";
      since?: number;
    };
    try {
      const queued = replayWebhookDeliveries({
        ids,
        subscriptionId: subscription_id,
        status,
        since,
      });
      sendSuccess(res, { queued });
    } catch (err) {
      logger.error("Failed to replay webhook deliveries", { error: formatError(err) });
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  },
);

router.get("/metrics", (_req, res) => {
  try {
    const metrics = collectIndexerMetrics();
    // Deprecated: top-level `metrics` is kept alongside `data` (#874).
    sendSuccess(res, metrics, { legacy: { metrics } });
  } catch (err) {
    logger.error("admin metrics endpoint failed to collect metrics", {
      error: formatError(err),
    });
    sendError(res, 500, "Failed to collect indexer metrics");
  }
});


router.get("/overview", (_req, res) => {
  try {
    const overview = getAdminOverview();
    sendSuccess(res, overview);
  } catch (err) {
    logger.error("Failed to compute admin overview", { error: formatError(err) });
    sendError(res, 500, "Internal server error");
  }
});

router.get("/jobs", validate(adminJobsQuerySchema, "query"), (req, res) => {
  const { status, cursor, limit } = (req as RequestWithValidatedQuery)
    .validatedQuery as z.infer<typeof adminJobsQuerySchema>;
  try {
    const result = getAdminJobs({ status, cursor, limit });
    // Deprecated: the same keys are kept at the top level alongside `data` (#874).
    sendSuccess(res, result, { legacy: { ...result } });
  } catch (err) {
    logger.error("Failed to list admin jobs", { error: formatError(err) });
    sendError(res, 500, "Internal server error");
  }
});

// POST /api/admin/undecodable-events/retry - re-decode events that were parked
// after a decoder failure, now that a fix is deployed (#933).
router.post("/undecodable-events/retry", async (req, res) => {
  auditAction(req, res, "retry_undecodable_events", null, () => ({}));
  try {
    const { retryUndecodableEvents } = await import("../indexer/poller.js");
    const result = await retryUndecodableEvents();
    sendSuccess(res, result, { legacy: { ...result } });
  } catch (err) {
    logger.error("Failed to retry undecodable events", { error: formatError(err) });
    sendError(res, 500, "Internal server error");
  }
});

router.get("/audit-log", validate(adminAuditLogQuerySchema, "query"), (req, res) => {
  const query = (req as RequestWithValidatedQuery)
    .validatedQuery as z.infer<typeof adminAuditLogQuerySchema>;
  try {
    const result = listAdminAuditLogs(query);
    sendSuccess(res, result.entries, {
      legacy: {
        entries: result.entries,
        auditLog: result.entries,
        logs: result.entries,
        nextCursor: result.nextCursor,
      },
    });
  } catch (err) {
    logger.error("Failed to list admin audit log", { error: formatError(err) });
    sendError(res, 500, "Internal server error");
  }
});

export default router;
