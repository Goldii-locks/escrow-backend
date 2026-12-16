import type { NextFunction, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { config } from "../config.js";
import logger from "../utils/logger.js";
import { maskAddress } from "../utils/log-redaction.js";

type RateBucket = {
  count: number;
  resetAt: number;
};

const windowMs = config.rateLimitWindowMs;

const generalMax =
  process.env.NODE_ENV === "test" ? 0 : config.rateLimitMax;

const strictMax =
  process.env.NODE_ENV === "test" ? 0 : config.rateLimitMaxStrict;

const walletLookupBuckets = new Map<string, RateBucket>();

const rateLimitMessage = { success: false, error: "Too many requests, please try again later" };

function resolveWalletLookupMax(): number {
  try {
    return config.byWalletRateLimitMax;
  } catch {
    return 30;
  }
}

export function resetByWalletRateLimitBuckets(): void {
  walletLookupBuckets.clear();
}

export const generalLimiter = rateLimit({
  windowMs,
  max: generalMax,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitMessage,
});

export const strictLimiter = rateLimit({
  windowMs,
  max: strictMax,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitMessage,
});

/**
 * Dedicated limit for the webhook subscription mutations (#604). The shared
 * general limiter is one bucket for every client, so a single caller could
 * exhaust it and lock everyone else out; these two routes also mutate
 * subscriptions, so they get their own budget on top of the general one.
 */
export const webhookLimiter = rateLimit({
  windowMs,
  max: () => config.webhookRateLimitMax,
  standardHeaders: true,
  legacyHeaders: false,
  message: rateLimitMessage,
  // Suite-wide requests come from one address, so the budget is skipped under
  // test rather than set to zero (a zero max rejects every request).
  skip: () => process.env.NODE_ENV === "test",
});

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

  let bucket = walletLookupBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + windowMs };
    walletLookupBuckets.set(key, bucket);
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
