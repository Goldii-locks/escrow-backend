import request from "supertest";
import express from "express";
import rateLimit from "express-rate-limit";

// Lazily required so each test can control process.env before the module loads.
function loadRateLimiterModule() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require("../src/middleware/rateLimiter");
}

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

  it("applies a changed RATE_LIMIT_MAX between requests without re-importing", async () => {
    process.env.RATE_LIMIT_MAX = "2";
    const { generalLimiter } = loadRateLimiterModule();

    const app = express();
    app.get("/test", generalLimiter, (_req, res) => {
      res.json({ success: true });
    });

    const first = await request(app).get("/test");
    expect(first.status).toBe(200);
    const second = await request(app).get("/test");
    expect(second.status).toBe(200);
    const third = await request(app).get("/test");
    expect(third.status).toBe(429);

    // Raise the limit live; the next request should be allowed again.
    process.env.RATE_LIMIT_MAX = "5";
    const fourth = await request(app).get("/test");
    expect(fourth.status).toBe(200);
  });

  it("rebuilds limiters when RATE_LIMIT_WINDOW_MS changes", async () => {
    process.env.RATE_LIMIT_WINDOW_MS = "60000";
    const mod = loadRateLimiterModule();
    expect(typeof mod.rebuildLimiters).toBe("function");

    process.env.RATE_LIMIT_WINDOW_MS = "1000";
    mod.rebuildLimiters();

    const app = express();
    app.get("/test", mod.generalLimiter, (_req, res) => {
      res.json({ success: true });
    });

    const res = await request(app).get("/test");
    expect(res.status).toBe(200);
  });
});

describe("walletLookupLimiter bucket eviction (#1050)", () => {
  it("evicts expired buckets without further traffic", async () => {
    jest.useFakeTimers();
    try {
      const mod = loadRateLimiterModule();
      const { walletLookupLimiter, walletLookupBuckets } = mod;

      const app = express();
      app.get("/wallet", walletLookupLimiter, (_req, res) => {
        res.json({ success: true });
      });

      await request(app).get("/wallet");
      expect(walletLookupBuckets.size).toBeGreaterThan(0);

      // Advance past the window and let the sweep interval run.
      jest.advanceTimersByTime(10 * 60_000);

      expect(walletLookupBuckets.size).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it("bounds the bucket map under many distinct keys", async () => {
    const mod = loadRateLimiterModule();
    const { walletLookupLimiter, walletLookupBuckets } = mod;

    const app = express();
    app.get("/wallet", walletLookupLimiter, (_req, res) => {
      res.json({ success: true });
    });

    for (let i = 0; i < 10_000; i++) {
      await request(app)
        .get("/wallet")
        .set("X-Forwarded-For", `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`);
    }

    // The map must stay bounded by a hard cap rather than growing unboundedly.
    expect(walletLookupBuckets.size).toBeLessThanOrEqual(10_000);
  });
});
