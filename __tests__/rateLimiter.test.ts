import request from "supertest";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import rateLimit from "express-rate-limit";

// Imported lazily; the limiters read RATE_LIMIT_* live, so one module
// instance serves every test.
const loadRateLimiterModule = () => import("../src/middleware/rateLimiter.js");

describe("Rate Limiting", () => {
  it("returns 429 after exceeding configured limit", async () => {
    const app = express();
    const testLimiter = rateLimit({
      windowMs: 60_000,
      max: 3,
      standardHeaders: true,
      legacyHeaders: false,
      message: {
        success: false,
        error: "Too many requests, please try again later.",
      },
    });

    app.get("/test", testLimiter, (_req, res) => {
      res.json({ success: true });
    });

    for (let i = 0; i < 3; i++) {
      const res = await request(app).get("/test");
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    }

    const res = await request(app).get("/test");
    expect(res.status).toBe(429);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toBe("Too many requests, please try again later.");
  });

  it("returns standard rate limit headers when limited", async () => {
    const app = express();
    const testLimiter = rateLimit({
      windowMs: 60_000,
      max: 1,
      standardHeaders: true,
      legacyHeaders: false,
      message: { success: false, error: "Too many requests" },
    });

    app.get("/test", testLimiter, (_req, res) => {
      res.json({ success: true });
    });

    await request(app).get("/test");

    const res = await request(app).get("/test");
    expect(res.status).toBe(429);
    expect(res.headers["ratelimit-remaining"]).toBe("0");
    expect(res.headers["ratelimit-limit"]).toBe("1");
    expect(res.headers["retry-after"]).toBeDefined();
  });
});

describe("generalLimiter live configuration (#1049)", () => {
  const originalMax = process.env.RATE_LIMIT_MAX;
  const originalWindow = process.env.RATE_LIMIT_WINDOW_MS;

  afterEach(() => {
    if (originalMax === undefined) delete process.env.RATE_LIMIT_MAX;
    else process.env.RATE_LIMIT_MAX = originalMax;
    if (originalWindow === undefined) delete process.env.RATE_LIMIT_WINDOW_MS;
    else process.env.RATE_LIMIT_WINDOW_MS = originalWindow;
  });

  describe("generalLimiter live configuration (#1049)", () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalMax = process.env.RATE_LIMIT_MAX;
    const originalWindow = process.env.RATE_LIMIT_WINDOW_MS;

    beforeEach(() => {
      // Exercise the real limiter rather than its test-environment skip.
      process.env.NODE_ENV = "development";
    });

    afterEach(() => {
      process.env.NODE_ENV = originalNodeEnv;
      if (originalMax === undefined) delete process.env.RATE_LIMIT_MAX;
      else process.env.RATE_LIMIT_MAX = originalMax;
      if (originalWindow === undefined) delete process.env.RATE_LIMIT_WINDOW_MS;
      else process.env.RATE_LIMIT_WINDOW_MS = originalWindow;
    });

    it("applies a changed RATE_LIMIT_MAX between requests without re-importing", async () => {
      process.env.RATE_LIMIT_MAX = "2";
      const { generalLimiter, rebuildLimiters } = await loadRateLimiterModule();
      rebuildLimiters(); // fresh store so earlier tests' hits do not count

      const app = express();
      app.get("/test", generalLimiter, (_req, res) => {
        res.json({ success: true });
      });

      expect((await request(app).get("/test")).status).toBe(200);
      expect((await request(app).get("/test")).status).toBe(200);
      expect((await request(app).get("/test")).status).toBe(429);

      // Raise the limit live; the next request should be allowed again.
      process.env.RATE_LIMIT_MAX = "5";
      expect((await request(app).get("/test")).status).toBe(200);
    });

    it("rebuilds limiters when RATE_LIMIT_WINDOW_MS changes", async () => {
      process.env.RATE_LIMIT_MAX = "100";
      process.env.RATE_LIMIT_WINDOW_MS = "60000";
      const { generalLimiter, rebuildLimiters } = await loadRateLimiterModule();

      process.env.RATE_LIMIT_WINDOW_MS = "1000";
      rebuildLimiters();

      const app = express();
      app.get("/test", generalLimiter, (_req, res) => {
        res.json({ success: true });
      });

      const res = await request(app).get("/test");
      expect(res.status).toBe(200);
      // express-rate-limit reports the window it was built with in RateLimit-Reset.
      expect(Number(res.headers["ratelimit-reset"])).toBeLessThanOrEqual(1);
    });
  });
});

describe("walletLookupLimiter bucket eviction (#1050)", () => {
  const hit = (
    limiter: (req: Request, res: Response, next: NextFunction) => void,
    ip: string,
  ) => {
    const req = { ip, socket: { remoteAddress: ip }, params: {} } as unknown as Request;
    const res = {
      setHeader: () => res,
      status: () => res,
      json: () => res,
    } as unknown as Response;
    limiter(req, res, () => {});
  };

  afterEach(async () => {
    (await loadRateLimiterModule()).resetByWalletRateLimitBuckets();
  });

  it("sweeps expired buckets without further traffic", async () => {
    const mod = await loadRateLimiterModule();
    mod.resetByWalletRateLimitBuckets();

    hit(mod.walletLookupLimiter, "203.0.113.7");
    expect(mod.walletLookupBucketCount()).toBe(1);

    // A sweep before the window closes keeps the bucket...
    mod.sweepWalletLookupBuckets(Date.now());
    expect(mod.walletLookupBucketCount()).toBe(1);

    // ...and one after it drops it, with no new request involved.
    mod.sweepWalletLookupBuckets(Date.now() + 10 * 60_000);
    expect(mod.walletLookupBucketCount()).toBe(0);
  });

  it("bounds the bucket map under many distinct keys", async () => {
    const mod = await loadRateLimiterModule();
    mod.resetByWalletRateLimitBuckets();

    for (let i = 0; i < 10_050; i++) {
      hit(mod.walletLookupLimiter, `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`);
    }

    expect(mod.walletLookupBucketCount()).toBeLessThanOrEqual(10_000);
  });
});
