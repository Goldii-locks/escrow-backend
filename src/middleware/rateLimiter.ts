import type { NextFunction, Request, RequestHandler, Response } from "express";
import rateLimit from "express-rate-limit";
import { config } from "../config.js";
import logger from "../utils/logger.js";
import { maskAddress } from "../utils/log-redaction.js";

type RateBucket = {
  count: number;
  resetAt: number;
};

const walletLookupBuckets = new Map<string, RateBucket>();

const WALLET_LOOKUP_MAX_KEYS = 10_000;
const WALLET_LOOKUP_SWEEP_INTERVAL_MS = 60_000;

const rateLimitMessage = { success: false, error: "Too many requests, please try again later" };

function resolveWalletLookupMax(): number {
  try {
    return config.byWalletRateLimitMax;
  } catch {
    return 30;
  }
}

function resolveWalletLookupWindowMs(): number {
  try {
    return config.rateLimitWindowMs;
  } catch {
    return 60_000;
  }
}

export function sweepWalletLookupBuckets(now: number = Date.now()): void {
  for (const [key, bucket] of walletLookupBuckets) {
    if (now >= bucket.resetAt) {
      walletLookupBuckets.delete(key);
    }
  }
}

function evictOldestWalletLookupBuckets(): void {
  while (walletLookupBuckets.size > WALLET_LOOKUP_MAX_KEYS) {
    const oldestKey = walletLookupBuckets.keys().next().value;
    if (oldestKey === undefined) break;
    walletLookupBuckets.delete(oldestKey);
  }
}

const walletLookupSweepTimer = setInterval(() => {
  sweepWalletLookupBuckets();
}, WALLET_LOOKUP_SWEEP_INTERVAL_MS);
if (typeof walletLookupSweepTimer.unref === "function") {
  walletLookupSweepTimer.unref();
}

/** Number of per-IP buckets currently tracked by walletLookupLimiter. */
export function walletLookupBucketCount(): number {
  return walletLookupBuckets.size;
}

export function resetByWalletRateLimitBuckets(): void {
  walletLookupBuckets.clear();
}

function buildGeneralLimiter() {
  return rateLimit({
    windowMs: config.rateLimitWindowMs,
    limit: () => config.rateLimitMax,
    skip: () => process.env.NODE_ENV === "test",
    standardHeaders: true,
    legacyHeaders: false,
    message: rateLimitMessage,
  });
}

function buildStrictLimiter() {
  return rateLimit({
    windowMs: config.rateLimitWindowMs,
    limit: () => config.rateLimitMaxStrict,
    skip: () => process.env.NODE_ENV === "test",
    standardHeaders: true,
    legacyHeaders: false,
    message: rateLimitMessage,
  });
}

/**
 * Dedicated limit for the webhook subscription mutations (#604). The shared
 * general limiter is one bucket for every client, so a single caller could
 * exhaust it and lock everyone else out; these two routes also mutate
 * subscriptions, so they get their own budget on top of the general one.
 */
function buildWebhookLimiter() {
  return rateLimit({
    windowMs: config.rateLimitWindowMs,
    max: () => config.webhookRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    message: rateLimitMessage,
    // Suite-wide requests come from one address, so the budget is skipped under
    // test rather than set to zero (a zero max rejects every request).
    skip: () => process.env.NODE_ENV === "test",
  });
}

let generalLimiterInstance = buildGeneralLimiter();
let strictLimiterInstance = buildStrictLimiter();
let webhookLimiterInstance = buildWebhookLimiter();

/**
 * Recreate the express-rate-limit instances so a changed
 * RATE_LIMIT_WINDOW_MS (or other construction-time setting) is picked up
 * without re-importing the module. Limits themselves are read lazily.
 */
/** @public Runtime hook: re-read construction-time settings (RATE_LIMIT_WINDOW_MS). */
export function rebuildLimiters(): void {
  generalLimiterInstance = buildGeneralLimiter();
  strictLimiterInstance = buildStrictLimiter();
  webhookLimiterInstance = buildWebhookLimiter();
}

export const generalLimiter: RequestHandler = (req, res, next) =>
  generalLimiterInstance(req, res, next);

export const strictLimiter: RequestHandler = (req, res, next) =>
  strictLimiterInstance(req, res, next);

export const webhookLimiter: RequestHandler = (req, res, next) =>
  webhookLimiterInstance(req, res, next);

function setRateLimitHeaders(
  res: Response,
  limit: number,
  remaining: number,
  resetAt: number,
): void {
  const resetSeconds = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
  res.setHeader("RateLimit-Limit", String(limit));
  res.setHeader("RateLimit-Remaining", String(remaining));
  res.setHeader("RateLimit-Reset", String(resetSeconds));
  res.setHeader("Retry-After", String(resetSeconds));
  // Legacy headers kept for one release for clients still reading them.
  res.setHeader("X-RateLimit-Limit", String(limit));
  res.setHeader("X-RateLimit-Remaining", String(remaining));
  res.setHeader("X-RateLimit-Reset", String(Math.ceil(resetAt / 1000)));
}

export function walletLookupLimiter(req: Request, res: Response, next: NextFunction): void {
  const key = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const walletLookupMax = resolveWalletLookupMax();
  const windowMs = resolveWalletLookupWindowMs();

  let bucket = walletLookupBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + windowMs };
    walletLookupBuckets.set(key, bucket);
    evictOldestWalletLookupBuckets();
  }

  bucket.count += 1;

  const remaining = Math.max(0, walletLookupMax - bucket.count);
  setRateLimitHeaders(res, walletLookupMax, remaining, bucket.resetAt);

  if (bucket.count > walletLookupMax) {
    const address = typeof req.params?.address === "string" ? req.params.address : undefined;
    logger.warn("Rate limit exceeded", { label: "by-wallet", address: maskAddress(address), status: 429 });
    res.status(429).json(rateLimitMessage);
    return;
  }

  next();
}
