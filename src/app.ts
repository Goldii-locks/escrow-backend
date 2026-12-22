import express from "express";
import helmet from "helmet";
import jobRoutes from "./routes/jobs.js";
import adminRoutes from "./routes/admin.js";
import webhookRoutes from "./routes/webhooks.js";
import notificationsRouter, { unsubscribeRouter } from "./routes/notifications.js";
import tokenRoutes from "./routes/tokens.js";
import statsRoutes from "./routes/stats.js";
import clientErrorRoutes from "./routes/client-errors.js";
import cspReportRoutes from "./routes/csp-report.js";
import disputeRoutes from "./routes/disputes.js";
import walletRoutes from "./routes/wallets.js";
import metricsRoutes from "./routes/metrics.js";
import templateRoutes from "./routes/templates.js";
import evidenceRoutes from "./routes/evidence.js";
import arbiterRoutes from "./routes/arbiters.js";
import arbiterProfileRoutes from "./routes/arbiter-profile.js";
import { generalLimiter } from "./middleware/rateLimiter.js";
import { legacyApiDeprecation } from "./middleware/api-version.js";
import { readinessHandler } from "./readiness.js";
import { globalCors } from "./middleware/global-cors.js";
import { validateAllowedOrigins } from "./middleware/job-contract-security.js";
import { requestIdMiddleware, requestLogger } from "./middleware/request-id.js";
import { globalErrorHandler } from "./middleware/error-handler.js";
import { resolveTrustProxy } from "./utils/trust-proxy.js";
import { config } from "./config.js";
import { sendError } from "./utils/api-response.js";
import { hasConfiguredApiKeys } from "./utils/api-keys.js";

// Fail fast in production rather than booting into a silently insecure or
// misdirected state. Without this the server starts happily and passes
// /health while serving job endpoints unauthenticated (API_KEY unset),
// rejecting the real frontend origin (ALLOWED_ORIGINS defaulting to
// localhost:3000), or indexing nothing against testnet (CONTRACT_ID unset).
const REQUIRED_PRODUCTION_ENV = [
  { name: "API_KEYS", alternatives: ["API_KEYS", "API_KEY"] },
  { name: "ADMIN_API_KEYS", alternatives: ["ADMIN_API_KEYS", "ADMIN_API_KEY"] },
  { name: "ALLOWED_ORIGINS", alternatives: ["ALLOWED_ORIGINS"] },
  { name: "CONTRACT_ID", alternatives: ["CONTRACT_ID"] },
  // #692: both RPC variables must be set explicitly in production; falling
  // back to testnet defaults against a mainnet RPC (or vice-versa) would
  // cause every transaction to fail at signature time.
  { name: "SOROBAN_RPC_URL", alternatives: ["SOROBAN_RPC_URL"] },
  { name: "SOROBAN_NETWORK_PASSPHRASE", alternatives: ["SOROBAN_NETWORK_PASSPHRASE"] },
] as const;

/**
 * Throw when a required production environment variable is missing.
 * Skipped entirely outside production. Accepts an explicit env mapping so it
 * can be unit tested without mutating process.env.
 */
export function assertProductionEnv(
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (env.NODE_ENV !== "production") {
    // #1068: warn outside production when outgoing mail would link to localhost.
    const warning = emailPublicBaseUrlProblem(env);
    if (warning) {
      console.warn(`[config] ${warning}`);
    }
    return;
  }
  const missing = REQUIRED_PRODUCTION_ENV.filter(({ name, alternatives }) => {
    if (name === "API_KEYS") {
      return !hasConfiguredApiKeys(env, "API_KEYS", "API_KEY");
    }
    if (name === "ADMIN_API_KEYS") {
      return !hasConfiguredApiKeys(env, "ADMIN_API_KEYS", "ADMIN_API_KEY");
    }
    return !alternatives.some((key) => env[key]);
  }).map(({ name }) => name);
  if (missing.length > 0) {
    throw new Error(
      `Missing required production environment variables: ${missing.join(", ")}`,
    );
  }
  // #1068: with SMTP configured, confirmation and unsubscribe links must not
  // point at localhost.
  const emailProblem = emailPublicBaseUrlProblem(env);
  if (emailProblem) {
    throw new Error(emailProblem);
  }
}

/**
 * #1068: returns a description of why EMAIL_PUBLIC_BASE_URL is unusable for
 * outgoing mail when SMTP_URL is set, or null when it is fine (or SMTP is off).
 */
function emailPublicBaseUrlProblem(env: NodeJS.ProcessEnv): string | null {
  if (!env.SMTP_URL) {
    return null;
  }
  const raw = env.EMAIL_PUBLIC_BASE_URL;
  if (!raw) {
    return "EMAIL_PUBLIC_BASE_URL must be set when SMTP_URL is configured";
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return `EMAIL_PUBLIC_BASE_URL must be a valid URL (got "${raw}")`;
  }
  if (parsed.protocol !== "https:") {
    return `EMAIL_PUBLIC_BASE_URL must use https: (got "${raw}")`;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost")) {
    return `EMAIL_PUBLIC_BASE_URL must not point at localhost (got "${raw}")`;
  }
  return null;
}

/**
 * #1052: validate ALLOWED_ORIGINS entries at startup so a malformed entry
 * (e.g. "not a url") or one carrying a non-root path fails boot loudly
 * instead of silently disabling CORS for that origin.
 */
function assertAllowedOrigins(
  env: NodeJS.ProcessEnv = process.env,
): void {
  validateAllowedOrigins(env.ALLOWED_ORIGINS);
}

/**
 * Global error handler (#603): body-parser errors (malformed JSON, oversized
 * payloads) keep their 4xx status; anything else is a 500 with no detail.
 */
export { globalErrorHandler } from "./middleware/error-handler.js";

/**
 * Build the configured Express app. Pure: no DB, poller, or listener side
 * effects, so tests can import it freely with supertest.
 */
export function createApp(): express.Express {
  assertAllowedOrigins();

  const app = express();

  // #600: key req.ip (and so every rate limiter) on the real client behind nginx.
  app.set("trust proxy", resolveTrustProxy());

  // First, so every later middleware and log line can use req.id (#773).
  app.use(requestIdMiddleware);
  app.use(globalCors());
  app.use(helmet());
  // Structured HTTP request logging (#86), tagged with the request id (#773).
  app.use(requestLogger);

  // #917, #918: Dedicated route-level body parsers with specific payload limits
  app.use("/api/v1/client-errors", clientErrorRoutes);
  app.use("/api/client-errors", clientErrorRoutes);
  app.use("/api/v1/csp-report", cspReportRoutes);
  app.use("/api/csp-report", cspReportRoutes);

  const jsonParser = express.json({ limit: config.jsonBodyLimit });
  app.use((req, res, next) => {
    // Deliverable uploads may include base64 files and enforce their own limit.
    if (/^\/api(?:\/v1)?\/jobs\/[^/]+\/deliverable\/?$/.test(req.path) && req.method === "POST") {
      return next();
    }
    return jsonParser(req, res, next);
  });

  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      contract: config.contractId,
      // #894: baked into the image so deploy smoke tests can prove which
      // build is actually serving traffic.
      version: process.env.GIT_SHA,
    });
  });

  // Readiness reflects the database and the poller; /health stays pure liveness.
  app.get("/ready", readinessHandler);
  app.use("/metrics", metricsRoutes);

  app.use("/api", legacyApiDeprecation);
  app.use("/api", generalLimiter);
  app.use("/api/v1/jobs", jobRoutes);
  app.use("/api/v1/admin", adminRoutes);
  app.use("/api/v1/webhooks", webhookRoutes);
  app.use("/api/v1/notifications", notificationsRouter);
  app.use("/api/v1/tokens", tokenRoutes);
  app.use("/api/v1/stats", statsRoutes);
  app.use("/api/v1/disputes", disputeRoutes);
  app.use("/api/v1/wallets", walletRoutes);
  app.use("/api/v1/templates", templateRoutes);
  app.use("/api/v1/evidence", evidenceRoutes);
  app.use("/api/v1/arbiters", arbiterRoutes);
  app.use("/api/v1/arbiters", arbiterProfileRoutes);
  app.use("/api/jobs", jobRoutes);
  app.use("/api/admin", adminRoutes);
  app.use("/api/webhooks", webhookRoutes);
  app.use("/api/notifications", notificationsRouter);
  app.use("/api/tokens", tokenRoutes);
  app.use("/api/stats", statsRoutes);
  app.use("/api/wallets", walletRoutes);
  app.use("/api/templates", templateRoutes);
  app.use("/api/evidence", evidenceRoutes);
  app.use("/api/disputes", disputeRoutes);
  app.use("/api/arbiters", arbiterRoutes);
  app.use("/api/arbiters", arbiterProfileRoutes);

  // One-click unsubscribe link is emitted at the app root (#1044).
  app.use(unsubscribeRouter);

  // JSON 404 for unknown routes instead of Express's HTML page (#869).
  app.use((_req, res) => sendError(res, 404, "Not found"));

  app.use(globalErrorHandler);

  return app;
}
