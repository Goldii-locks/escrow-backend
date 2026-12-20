import { Router } from "express";
import type { Request, Response, NextFunction } from "express";
import { config } from "../config.js";
import { sendSuccess, sendError } from "../utils/api-response.js";
import { validate } from "../middleware/validate.js";
import { makeRouteLimiter } from "../middleware/job-contract-rate-limit.js";
import {
  emailSubscribeBodySchema,
  type EmailSubscribeBody,
} from "../schemas/notifications.js";
import {
  confirmEmailSubscription,
  countEmailSubscriptionsForEmail,
  getEmailSubscriptionByConfirmationToken,
  getEmailSubscriptionByUnsubscribeToken,
  hasEmailSubscription,
  removeEmailSubscriptionByUnsubscribeToken,
  upsertEmailSubscription,
} from "../indexer/db.js";
import { isEmailNotificationsEnabled, sendMail } from "../utils/mail.js";
import {
  buildConfirmUrl,
  buildUnsubscribeUrl,
  escapeHtml,
  renderConfirmationEmail,
} from "../utils/email-templates.js";
import { formatError } from "../utils/format-error.js";
import logger from "../utils/logger.js";
import { truncateForLog } from "../utils/log-redaction.js";

// ---------------------------------------------------------------------------
// Per-contract email notifications (#1044)
// ---------------------------------------------------------------------------
// Unauthenticated endpoints for individual clients/freelancers who cannot use
// the admin-gated /api/webhooks/* routes. Anti-abuse is layered:
//   * per-IP rate limit      -> stops a single caller spamming subscriptions
//   * per-email rate limit    -> stops mail-bombing one recipient
//   * per-email subscription cap -> bounds pending/active rows per address
// and every subscription must be confirmed before any mail is delivered.
//
// Confirm/unsubscribe (#1121): a bare GET on these links never changes state
// — mail gateways and antivirus products routinely pre-fetch every link in an
// incoming message, and a GET that confirms or cancels a subscription lets
// that pre-fetch do it instead of the recipient. GET only looks up and
// renders the token; the actual write happens on POST, either from the
// confirm-page form a real click submits, or (for unsubscribe) from a mail
// client's RFC 8058 one-click POST, which carries no body of its own.

const router = Router();

const FEATURE_DISABLED_MESSAGE = "Email notifications are not enabled";
const DISABLED_RESPONSE = { status: 503, error: FEATURE_DISABLED_MESSAGE } as const;

function requireEmailNotificationsEnabled(
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!isEmailNotificationsEnabled()) {
    sendError(res, DISABLED_RESPONSE.status, DISABLED_RESPONSE.error);
    return;
  }
  next();
}

// #1120: buckets are plain Maps with no eviction, so an unauthenticated
// caller sending one request per distinct address/IP grows them forever.
// `makeRouteLimiter` already sweeps expired entries on a timer and caps each
// map at a fixed size (evicting the oldest key past that cap); reuse it for
// both the per-IP and per-email limiter here instead of hand-rolling a
// second, unbounded implementation.
const emailSubscribeIpRateLimit = makeRouteLimiter({
  envPrefix: "EMAIL_RATE_LIMIT_IP", // unused: resolveMax/resolveWindowMs below read the existing EMAIL_RATE_LIMIT_* vars instead.
  defaultMax: 5,
  defaultWindowMs: 3600000,
  resolveMax: () => config.emailRateLimitMaxPerIp,
  resolveWindowMs: () => config.emailRateLimitWindowMs,
  onLimited: (req) =>
    logger.warn("Email subscription rate limit exceeded (ip)", {
      contractId: (req.body as { contract_id?: unknown })?.contract_id,
    }),
});

const emailSubscribeEmailRateLimit = makeRouteLimiter({
  envPrefix: "EMAIL_RATE_LIMIT_EMAIL", // unused, same reason as above.
  defaultMax: 3,
  defaultWindowMs: 3600000,
  resolveMax: () => config.emailRateLimitMaxPerEmail,
  resolveWindowMs: () => config.emailRateLimitWindowMs,
  keyFn: (req) => (req.body as { email?: unknown })?.email as string ?? "unknown",
  onLimited: (req) =>
    logger.warn("Email subscription rate limit exceeded (email)", {
      contractId: (req.body as { contract_id?: unknown })?.contract_id,
    }),
});

/** Reset the limiter state (used by tests). */
export function resetEmailRateLimitBuckets(): void {
  emailSubscribeIpRateLimit.reset();
  emailSubscribeEmailRateLimit.reset();
}

function tokenFromQuery(req: Request): string {
  return typeof req.query.token === "string" ? req.query.token : "";
}

/** Minimal, dependency-free confirm-before-acting page (#1121). */
function renderActionPage(opts: {
  title: string;
  message: string;
  actionUrl: string;
  buttonLabel: string;
}): string {
  const { title, message, actionUrl, buttonLabel } = opts;
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    "</head>",
    "<body>",
    `<h1>${escapeHtml(title)}</h1>`,
    `<p>${escapeHtml(message)}</p>`,
    `<form method="POST" action="${escapeHtml(actionUrl)}">`,
    `<button type="submit">${escapeHtml(buttonLabel)}</button>`,
    "</form>",
    "</body>",
    "</html>",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// POST /api/notifications/email – start a double-opt-in subscription
// ---------------------------------------------------------------------------
router.post(
  "/email",
  validate(emailSubscribeBodySchema, "body", (req) =>
    logger.warn("Invalid email subscription request body", {
      contractId: truncateForLog((req.body as { contract_id?: unknown })?.contract_id),
    }),
  ),
  requireEmailNotificationsEnabled,
  emailSubscribeIpRateLimit,
  emailSubscribeEmailRateLimit,
  async (req: Request, res: Response) => {
    const { contract_id: contractId, email, event_types: eventTypes } =
      req.body as EmailSubscribeBody;

    // Cap only applies when this (contract, email) pair is new; refreshing an
    // existing subscription must always be allowed.
    if (
      !hasEmailSubscription(contractId, email) &&
      countEmailSubscriptionsForEmail(email) >= config.emailMaxSubscriptionsPerEmail
    ) {
      logger.warn("Email subscription cap reached", { contractId });
      sendError(res, 429, "Too many active subscriptions for this email address");
      return;
    }

    try {
      const subscription = upsertEmailSubscription(
        contractId,
        email,
        eventTypes ?? ["*"],
      );

      const { subject, text, html } = renderConfirmationEmail({
        contractId,
        confirmUrl: buildConfirmUrl(subscription.confirmation_token),
        unsubscribeUrl: buildUnsubscribeUrl(subscription.unsubscribe_token),
      });
      // Best-effort: a mail outage must not fail the subscription request.
      // No List-Unsubscribe header here (#1122): this is the one-time
      // confirmation message for a subscription that isn't active yet.
      await sendMail({ to: email, subject, text, html });

      logger.info("Email subscription created (pending confirmation)", {
        contractId,
        subscriptionId: subscription.id,
      });
      sendSuccess(res, {
        message: "Confirmation email sent",
        contract_id: contractId,
      });
    } catch (err) {
      logger.error("Failed to create email subscription", {
        contractId,
        error: formatError(err),
      });
      sendError(res, 500, "Internal server error");
    }
  },
);

// ---------------------------------------------------------------------------
// GET /api/notifications/email/confirm?token=... – render a confirm page
// POST /api/notifications/email/confirm?token=... – complete the opt-in
// ---------------------------------------------------------------------------
router.get("/email/confirm", requireEmailNotificationsEnabled, (req: Request, res: Response) => {
  const token = tokenFromQuery(req);
  if (token.trim() === "") {
    sendError(res, 400, "token is required");
    return;
  }

  const subscription = getEmailSubscriptionByConfirmationToken(token);
  if (!subscription) {
    sendError(res, 400, "Invalid or expired confirmation token");
    return;
  }

  res.type("html").send(
    renderActionPage({
      title: "Confirm your notification subscription",
      message: `Confirm email notifications for contract ${subscription.contract_id}?`,
      actionUrl: `${req.baseUrl}${req.path}?token=${encodeURIComponent(token)}`,
      buttonLabel: "Confirm subscription",
    }),
  );
});

router.post("/email/confirm", requireEmailNotificationsEnabled, (req: Request, res: Response) => {
  const token = tokenFromQuery(req);
  if (token.trim() === "") {
    sendError(res, 400, "token is required");
    return;
  }

  const subscription = confirmEmailSubscription(token);
  if (!subscription) {
    sendError(res, 400, "Invalid or expired confirmation token");
    return;
  }

  logger.info("Email subscription confirmed", {
    contractId: subscription.contract_id,
    subscriptionId: subscription.id,
  });
  sendSuccess(res, { message: "Subscription confirmed", contract_id: subscription.contract_id });
});

// ---------------------------------------------------------------------------
// GET /unsubscribe?token=... – render an unsubscribe page
// POST /unsubscribe?token=... – one-click unsubscribe (also the RFC 8058
// target mail clients POST to directly with no body of their own, #1122)
// (also mounted at /api/notifications/email/unsubscribe and the legacy root
// /unsubscribe for emails already sent)
// ---------------------------------------------------------------------------
function handleUnsubscribeGet(req: Request, res: Response): void {
  if (!isEmailNotificationsEnabled()) {
    sendError(res, DISABLED_RESPONSE.status, DISABLED_RESPONSE.error);
    return;
  }
  const token = tokenFromQuery(req);
  if (token.trim() === "") {
    sendError(res, 400, "token is required");
    return;
  }

  const subscription = getEmailSubscriptionByUnsubscribeToken(token);
  if (!subscription) {
    sendError(res, 404, "Subscription not found");
    return;
  }

  res.type("html").send(
    renderActionPage({
      title: "Unsubscribe",
      message: `Stop email notifications for contract ${subscription.contract_id}?`,
      actionUrl: `${req.baseUrl}${req.path}?token=${encodeURIComponent(token)}`,
      buttonLabel: "Unsubscribe",
    }),
  );
}

function handleUnsubscribePost(req: Request, res: Response): void {
  if (!isEmailNotificationsEnabled()) {
    sendError(res, DISABLED_RESPONSE.status, DISABLED_RESPONSE.error);
    return;
  }
  const token = tokenFromQuery(req);
  if (token.trim() === "") {
    sendError(res, 400, "token is required");
    return;
  }

  const removed = removeEmailSubscriptionByUnsubscribeToken(token);
  if (!removed) {
    sendError(res, 404, "Subscription not found");
    return;
  }

  logger.info("Email subscription removed via one-click unsubscribe");
  sendSuccess(res, { message: "Unsubscribed successfully" });
}

router.get("/email/unsubscribe", handleUnsubscribeGet);
router.post("/email/unsubscribe", handleUnsubscribePost);

export const unsubscribeRouter = Router();
unsubscribeRouter.get("/unsubscribe", handleUnsubscribeGet);
unsubscribeRouter.post("/unsubscribe", handleUnsubscribePost);

export default router;
