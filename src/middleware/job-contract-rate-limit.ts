import type { NextFunction, Request, Response } from "express";
import { readIntEnv, registerRouteRateLimitEnv } from "../config.js";

export type RateBucket = { count: number; resetAt: number };

export interface RouteLimiterOptions {
  name?: string;
  /** Env var prefix (`${envPrefix}_MAX` / `_WINDOW_MS`). Omit only when both resolvers are supplied. */
  envPrefix?: string;
  defaultMax: number;
  defaultWindowMs: number;
  maxKeys?: number;
  /** Override the `${envPrefix}_MAX` env lookup, e.g. to share an existing config getter. */
  resolveMax?: () => number;
  /** Override the `${envPrefix}_WINDOW_MS` env lookup, e.g. to share an existing config getter. */
  resolveWindowMs?: () => number;
  /** Bucket key extractor. Defaults to the caller's IP. */
  keyFn?: (req: Request) => string;
  /** Called right before a request is rejected with 429 (e.g. to log it). */
  onLimited?: (req: Request) => void;
}

const DEFAULT_MAX_KEYS = 10_000;

export type RouteLimiterMiddleware = ((req: Request, res: Response, next: NextFunction) => void) & {
  middleware: RouteLimiterMiddleware;
  reset: () => void;
  buckets: Map<string, RateBucket>;
  sweep: () => void;
};

export function makeRouteLimiter(options: RouteLimiterOptions): RouteLimiterMiddleware {
  const { envPrefix, defaultMax, defaultWindowMs } = options;
  const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
  // Skip registering the env-based `${envPrefix}_*` pair when the caller
  // supplies its own resolvers (e.g. to share an existing config getter):
  // registering it anyway would validate env vars nothing ever reads.
  if (!options.resolveMax || !options.resolveWindowMs) {
    if (!envPrefix) {
      throw new Error("makeRouteLimiter needs envPrefix unless both resolveMax and resolveWindowMs are given");
    }
    registerRouteRateLimitEnv(envPrefix, defaultMax, defaultWindowMs);
  }
  const buckets = new Map<string, RateBucket>();
  let sweepTimer: NodeJS.Timeout | null = null;

  function sweep(now = Date.now()): void {
    for (const [key, bucket] of buckets.entries()) {
      if (now >= bucket.resetAt) buckets.delete(key);
    }
    if (buckets.size === 0 && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  function evictOldest(): void {
    while (buckets.size > maxKeys) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  function ensureSweepTimer(windowMs: number): void {
    if (!sweepTimer) {
      sweepTimer = setInterval(() => sweep(), windowMs);
      if (typeof sweepTimer.unref === "function") sweepTimer.unref();
    }
  }

  const resolveWindowMs =
    options.resolveWindowMs ?? ((): number => readIntEnv(`${envPrefix}_WINDOW_MS`, defaultWindowMs, 1));

  const resolveMaxRequests =
    options.resolveMax ?? ((): number => readIntEnv(`${envPrefix}_MAX`, defaultMax, 1));

  const keyFn = options.keyFn ?? ((req: Request): string => req.ip || req.socket?.remoteAddress || "unknown");

  const middleware = (req: Request, res: Response, next: NextFunction): void => {
    const windowMs = resolveWindowMs();
    const maxRequests = resolveMaxRequests();
    ensureSweepTimer(windowMs);

    const key = keyFn(req);
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
      if (buckets.size > maxKeys) evictOldest();
    }

    bucket.count += 1;
    const remaining = Math.max(0, maxRequests - bucket.count);
    res.setHeader("X-RateLimit-Limit", String(maxRequests));
    res.setHeader("X-RateLimit-Remaining", String(remaining));
    res.setHeader("X-RateLimit-Reset", String(Math.ceil(bucket.resetAt / 1000)));

    if (bucket.count > maxRequests) {
      options.onLimited?.(req);
      res.status(429).json({ success: false, error: "Too many requests, please try again later" });
      return;
    }

    next();
  };

  middleware.middleware = middleware as RouteLimiterMiddleware;
  middleware.buckets = buckets;
  middleware.sweep = sweep;
  middleware.reset = () => {
    buckets.clear();
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  };

  return middleware as RouteLimiterMiddleware;
}

export const jobContractRateLimit = makeRouteLimiter({ envPrefix: "JOB_CONTRACT_RATE", defaultMax: 30, defaultWindowMs: 60000 });
export const resetJobContractRateLimitBuckets = (): void => jobContractRateLimit.reset();
export const partialReleaseRateLimit = makeRouteLimiter({ envPrefix: "PARTIAL_RELEASE_RATE", defaultMax: 10, defaultWindowMs: 60000 });
export const resetPartialReleaseRateLimitBuckets = (): void => partialReleaseRateLimit.reset();
export const partialPaymentAllocatorRateLimit = makeRouteLimiter({ envPrefix: "PARTIAL_PAYMENT_ALLOCATOR_RATE", defaultMax: 50, defaultWindowMs: 60000 });
export const resetPartialPaymentAllocatorRateLimitBuckets = (): void => partialPaymentAllocatorRateLimit.reset();
export const whitelistUpdateRateLimit = makeRouteLimiter({ envPrefix: "JOB_WHITELIST_UPDATE_RATE", defaultMax: 10, defaultWindowMs: 60000 });
export const resetWhitelistUpdateRateLimitBuckets = (): void => whitelistUpdateRateLimit.reset();
export const jobWhitelistRateLimit = makeRouteLimiter({ envPrefix: "JOB_WHITELIST_RATE", defaultMax: 20, defaultWindowMs: 60000 });
export const resetJobWhitelistRateLimitBuckets = (): void => jobWhitelistRateLimit.reset();
export const timeRemainingRateLimit = makeRouteLimiter({ envPrefix: "TIME_REMAINING_RATE", defaultMax: 60, defaultWindowMs: 60000 });
export const resetTimeRemainingRateLimitBuckets = (): void => timeRemainingRateLimit.reset();
export const buildTxRateLimit = makeRouteLimiter({ envPrefix: "BUILD_TX_RATE", defaultMax: 20, defaultWindowMs: 60000 });
export const resetBuildTxRateLimitBuckets = (): void => buildTxRateLimit.reset();
export const createJobDraftRateLimit = makeRouteLimiter({ envPrefix: "CREATE_JOB_DRAFT_RATE", defaultMax: 5, defaultWindowMs: 60000 });
export const resetCreateJobDraftRateLimitBuckets = (): void => createJobDraftRateLimit.reset();
export const claimAutoReleaseRateLimit = makeRouteLimiter({ envPrefix: "CLAIM_AUTO_RELEASE_RATE", defaultMax: 10, defaultWindowMs: 60000 });
export const resetClaimAutoReleaseRateLimitBuckets = (): void => claimAutoReleaseRateLimit.reset();
export const submitRateLimit = makeRouteLimiter({ envPrefix: "SUBMIT_RATE", defaultMax: 5, defaultWindowMs: 60000 });
export const resetSubmitRateLimitBuckets = (): void => submitRateLimit.reset();
