import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import type { Request, Response, NextFunction } from "express";
import {
  makeRouteLimiter,
  jobContractRateLimit,
  resetJobContractRateLimitBuckets,
} from "../src/middleware/job-contract-rate-limit.js";

describe("makeRouteLimiter eviction", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    resetJobContractRateLimitBuckets();
  });

  afterEach(() => {
    resetJobContractRateLimitBuckets();
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it("removes buckets for expired keys when advancing past the window with 10k distinct IPs", () => {
    const createMockRes = (): Response =>
      ({
        setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      } as unknown as Response);

    const next: NextFunction = jest.fn();

    // 10k distinct IPs using jobContractRateLimit
    for (let i = 0; i < 10000; i++) {
      const ip = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
      const req = { ip } as Request;
      jobContractRateLimit(req, createMockRes(), next);
    }

    expect(jobContractRateLimit.buckets.size).toBe(10000);

    // Advance past the window (60,000ms)
    jest.advanceTimersByTime(60001);

    expect(jobContractRateLimit.buckets.size).toBe(0);
  });

  it("removes buckets for custom makeRouteLimiter instance with 10k distinct IPs", () => {
    const limiter = makeRouteLimiter({
      name: "custom-test",
      envPrefix: "CUSTOM_TEST_RATE",
      defaultMax: 5,
      defaultWindowMs: 30000,
    });

    const createMockRes = (): Response =>
      ({
        setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      } as unknown as Response);

    const next: NextFunction = jest.fn();

    for (let i = 0; i < 10000; i++) {
      const ip = `192.168.${Math.floor(i / 256)}.${i % 256}`;
      const req = { ip } as Request;
      limiter(req, createMockRes(), next);
    }

    expect(limiter.buckets.size).toBe(10000);

    jest.advanceTimersByTime(30001);

    expect(limiter.buckets.size).toBe(0);
    limiter.reset();
  });

  it("evicts the oldest bucket once a small maxKeys cap is exceeded (#1120)", () => {
    const limiter = makeRouteLimiter({
      envPrefix: "CAP_TEST_RATE",
      defaultMax: 100,
      defaultWindowMs: 60000,
      maxKeys: 3,
    });

    const createMockRes = (): Response =>
      ({
        setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      } as unknown as Response);
    const next: NextFunction = jest.fn();

    for (const ip of ["1.1.1.1", "2.2.2.2", "3.3.3.3", "4.4.4.4"]) {
      limiter({ ip } as Request, createMockRes(), next);
    }

    // Capped at 3 even though 4 distinct keys were seen; the oldest (1.1.1.1)
    // was evicted to make room for the newest.
    expect(limiter.buckets.size).toBe(3);
    expect(limiter.buckets.has("1.1.1.1")).toBe(false);
    expect(limiter.buckets.has("4.4.4.4")).toBe(true);

    limiter.reset();
  });

  it("supports a custom keyFn, resolveMax/resolveWindowMs and onLimited (#1120)", () => {
    const onLimited = jest.fn();
    const limiter = makeRouteLimiter({
      envPrefix: "UNUSED_PREFIX",
      defaultMax: 999,
      defaultWindowMs: 999,
      resolveMax: () => 1,
      resolveWindowMs: () => 60000,
      keyFn: (req) => (req.body as { email?: string })?.email ?? "unknown",
      onLimited,
    });

    const createMockRes = (): Response =>
      ({
        setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      } as unknown as Response);
    const next: NextFunction = jest.fn();

    const req = { ip: "9.9.9.9", body: { email: "a@example.com" } } as Request;
    limiter(req, createMockRes(), next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(onLimited).not.toHaveBeenCalled();

    // Same email, different IP: the custom keyFn means this still counts
    // against the same bucket and is rejected on the resolveMax(1) ceiling.
    const secondReq = { ip: "8.8.8.8", body: { email: "a@example.com" } } as Request;
    const res = createMockRes();
    limiter(secondReq, res, next);
    expect(res.status).toHaveBeenCalledWith(429);
    expect(onLimited).toHaveBeenCalledTimes(1);
    expect(onLimited).toHaveBeenCalledWith(secondReq);

    limiter.reset();
  });
});
