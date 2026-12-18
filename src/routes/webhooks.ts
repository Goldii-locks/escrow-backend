import { randomUUID } from "crypto";
import { Router } from "express";
import type { Request, Response } from "express";
import { sendSuccess, sendError } from "../utils/api-response.js";
import { requireApiKey } from "../middleware/apiKeyAuth.js";
import {
  ensureSigningSecret,
  getSubscriptionsForContract,
  recordAdminAuditLog,
  type EventDbRow,
} from "../indexer/db.js";
import { requireAdmin, type AdminRequest } from "../middleware/adminAuth.js";
import { webhookLimiter } from "../middleware/rateLimiter.js";
import logger from "../utils/logger.js";
import { formatError } from "../utils/format-error.js";
import { deliverToUrl } from "../indexer/webhook-delivery.js";
import {
  dispatchSubscribe,
  dispatchUnsubscribe,
} from "../utils/webhook_dispatcher.js";
// NOTE: src/utils/webhook_dispatcher.ts is the single live webhook dispatcher.
// The unreachable src/indexer/webhook_dispatcher.ts was removed as part of this fix.

const router = Router();

type TargetResolver = string | null | undefined | ((req: Request) => unknown);
type ParamsResolver = unknown;

function isCallableResolver(val: unknown): val is (req: Request) => unknown {
  return typeof val === "function";
}

function auditAction(
  req: Request,
  res: Response,
  action: string,
  targetOrFn: TargetResolver,
  paramsOrFn?: ParamsResolver,
): void {
  res.on("finish", () => {
    try {
      const adminReq = req as AdminRequest;
      const keyIndex = adminReq.adminKeyIndex ?? 0;
      const rawTarget = isCallableResolver(targetOrFn) ? targetOrFn(req) : targetOrFn;
      const target = Array.isArray(rawTarget)
        ? rawTarget.join(",")
        : (rawTarget !== undefined && rawTarget !== null ? String(rawTarget) : null);
      const params = isCallableResolver(paramsOrFn) ? paramsOrFn(req) : (paramsOrFn ?? req.body);
      recordAdminAuditLog({
        key_index: keyIndex,
        request_id: req.id ?? null,
        method: req.method,
        path: req.originalUrl || req.path,
        action,
        target,
        params,
        status: res.statusCode,
      });
    } catch (err) {
      logger.error("Failed to record admin audit log", { error: formatError(err) });
    }
  });
}

function maskWebhookUrlQuery(webhookUrl: string): string {
  try {
    const url = new URL(webhookUrl);
    url.search = "";
    return url.toString();
  } catch {
    const queryIndex = webhookUrl.indexOf("?");
    return queryIndex === -1 ? webhookUrl : webhookUrl.slice(0, queryIndex);
  }
}

function parseEventTypes(eventTypes: string): unknown[] {
  if (eventTypes === "*") return ["*"];

  try {
    const parsed: unknown = JSON.parse(eventTypes);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Parse a stored `filters_json` value for the API response (#1041). Malformed
 * or absent values become null so a corrupt row never breaks the listing.
 */
function parseFilters(filtersJson: string | null | undefined): unknown {
  if (!filtersJson) return null;
  try {
    const parsed: unknown = JSON.parse(filtersJson);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

router.get("/subscriptions", requireApiKey, (req, res) => {
  const contractId = req.query.contract_id;
  if (typeof contractId !== "string" || contractId.trim().length === 0) {
    return sendError(res, 400, "contract_id is required");
  }

  const subscriptions = getSubscriptionsForContract(contractId).map((subscription) => ({
    id: subscription.id,
    webhook_url: maskWebhookUrlQuery(subscription.webhook_url),
    event_types: parseEventTypes(subscription.event_types),
    filters: parseFilters(subscription.filters_json),
    created_at: subscription.created_at,
  }));

  sendSuccess(res, { subscriptions });
});

// Both mutation routes are credentialed and rate limited (#604). Without
// the admin key, anyone who could guess a contract_id + webhook_url pair
// could cut off another integrator's notifications (unsubscribe) or register
// unlimited callback URLs (subscribe). The limiter runs first so unbounded
// credential guessing cannot reach the auth check either.
router.post("/subscribe", webhookLimiter, requireAdmin, (req, res) => {
  auditAction(req, res, "create_webhook_subscription", () => req.body?.contract_id, () => req.body);
  const result = dispatchSubscribe({
    contract_id: req.body?.contract_id,
    webhook_url: req.body?.webhook_url,
    event_types: req.body?.event_types,
    filters: req.body?.filters,
  }, req.id);

  if (!result.ok) {
    return sendError(res, result.status, result.error);
  }

  // The signing secret is returned only when this call created it (#1140);
  // re-subscribing an existing pair never reveals it again.
  const { secret, created } = ensureSigningSecret(result.subscription.id);
  sendSuccess(res, {
    subscription: result.subscription,
    ...(created ? { signing_secret: secret } : {}),
    traceId: result.traceId,
  });
});

// Lets an integrator verify their endpoint/TLS before a real on-chain event
// happens (#858), without creating a webhook_deliveries row or touching the
// subscription's failure counters — a failed ping must not auto-disable a
// subscription or appear in dead-letter listings.
router.post("/test", webhookLimiter, requireAdmin, async (req, res) => {
  const contractId = req.body?.contract_id;
  const webhookUrl = req.body?.webhook_url;
  auditAction(req, res, "test_webhook_subscription", () => (typeof contractId === "string" ? contractId : null), () => ({
    contract_id: typeof contractId === "string" ? contractId : null,
    webhook_url: typeof webhookUrl === "string" ? webhookUrl.split("?")[0] : null,
  }));
  if (typeof contractId !== "string" || contractId.trim().length === 0) {
    return sendError(res, 400, "contract_id is required");
  }
  if (typeof webhookUrl !== "string" || webhookUrl.trim().length === 0) {
    return sendError(res, 400, "webhook_url is required");
  }

  const subscription = getSubscriptionsForContract(contractId).find(
    (sub) => sub.webhook_url === webhookUrl,
  );
  if (!subscription) {
    return sendError(
      res,
      404,
      "No webhook subscription matches that contract_id and webhook_url",
    );
  }

  const pingEvent: EventDbRow = {
    id: -1,
    contract_id: contractId,
    event_type: "ping",
    event_id: `ping:${randomUUID()}`,
    ledger_sequence: 0,
    timestamp: Math.floor(Date.now() / 1000),
    data_json: "{}",
    created_at: new Date().toISOString(),
  };

  const outcome = await deliverToUrl(webhookUrl, pingEvent, undefined, {
    signingSecret: ensureSigningSecret(subscription.id).secret,
  });
  sendSuccess(res, {
    ok: outcome.ok,
    status: outcome.status,
    errorCode: outcome.errorCode,
    durationMs: outcome.durationMs,
  });
});

router.post("/unsubscribe", webhookLimiter, requireAdmin, (req, res) => {
  auditAction(req, res, "remove_webhook_subscription", () => req.body?.contract_id, () => req.body);
  const result = dispatchUnsubscribe({
    contract_id: req.body?.contract_id,
    webhook_url: req.body?.webhook_url,
  }, req.id);

  if (!result.ok) {
    return sendError(res, result.status, result.error);
  }

  sendSuccess(res, {
    message: "Unsubscribed successfully",
    traceId: result.traceId,
  });
});

export default router;
