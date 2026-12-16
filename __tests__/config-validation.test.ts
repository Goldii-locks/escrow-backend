import { config, validateConfigAtStartup } from "../src/config.js";
import { submitRateLimit } from "../src/middleware/job-contract-rate-limit.js";

describe("numeric env validation (#624)", () => {
  const OLD_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it("uses defaults when variables are unset", () => {
    delete process.env.POLL_INTERVAL_MS;
    delete process.env.RATE_LIMIT_MAX;
    delete process.env.WHITELIST_CACHE_TTL_S;
    expect(config.pollIntervalMs).toBe(15000);
    expect(config.rateLimitMax).toBe(100);
    expect(config.whitelistCacheTtlS).toBe(60);
    expect(() => validateConfigAtStartup()).not.toThrow();
  });

  it("POLL_INTERVAL_MS=abc fails startup naming the variable", () => {
    process.env.POLL_INTERVAL_MS = "abc";
    expect(() => validateConfigAtStartup()).toThrow(/POLL_INTERVAL_MS/);
  });

  it("RECONCILE_INTERVAL_MS=abc fails startup naming the variable (#926)", () => {
    process.env.RECONCILE_INTERVAL_MS = "abc";
    expect(() => validateConfigAtStartup()).toThrow(/RECONCILE_INTERVAL_MS/);
  });

  it("truncated numbers like RATE_LIMIT_MAX=100r fail startup", () => {
    process.env.RATE_LIMIT_MAX = "100r";
    expect(() => config.rateLimitMax).toThrow(/RATE_LIMIT_MAX/);
    expect(() => validateConfigAtStartup()).toThrow(/RATE_LIMIT_MAX/);
  });

  it("accepts valid overrides live without re-importing", () => {
    process.env.POLL_INTERVAL_MS = "5000";
    expect(config.pollIntervalMs).toBe(5000);
  });

  it("empty-but-set values fall back to defaults", () => {
    process.env.POLL_INTERVAL_MS = "";
    expect(config.pollIntervalMs).toBe(15000);
  });

  it("SUBMIT_RATE_MAX=abc fails startup naming the variable (#873)", () => {
    void submitRateLimit; // module import registers the SUBMIT_RATE prefix
    process.env.SUBMIT_RATE_MAX = "abc";
    expect(() => validateConfigAtStartup()).toThrow(/SUBMIT_RATE_MAX/);
  });

  it("route limiter and webhook defaults are unchanged when unset (#873)", () => {
    delete process.env.SUBMIT_RATE_MAX;
    delete process.env.SUBMIT_RATE_WINDOW_MS;
    delete process.env.WEBHOOK_RATE_LIMIT_MAX;
    expect(config.webhookRateLimitMax).toBe(30);
    expect(() => validateConfigAtStartup()).not.toThrow();
  });

  it("WEBHOOK_RATE_LIMIT_MAX=20/min fails startup (#873)", () => {
    process.env.WEBHOOK_RATE_LIMIT_MAX = "20/min";
    expect(() => validateConfigAtStartup()).toThrow(/WEBHOOK_RATE_LIMIT_MAX/);
  });
});

describe("JSON_BODY_LIMIT validation (#1066)", () => {
  const OLD_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it("JSON_BODY_LIMIT=abc fails startup naming the variable", () => {
    process.env.JSON_BODY_LIMIT = "abc";
    expect(() => validateConfigAtStartup()).toThrow(/JSON_BODY_LIMIT/);
  });

  it("JSON_BODY_LIMIT=0 fails startup naming the variable", () => {
    process.env.JSON_BODY_LIMIT = "0";
    expect(() => validateConfigAtStartup()).toThrow(/JSON_BODY_LIMIT/);
  });

  it("JSON_BODY_LIMIT=64kb passes", () => {
    process.env.JSON_BODY_LIMIT = "64kb";
    expect(() => validateConfigAtStartup()).not.toThrow();
  });

  it("JSON_BODY_LIMIT=1mb passes", () => {
    process.env.JSON_BODY_LIMIT = "1mb";
    expect(() => validateConfigAtStartup()).not.toThrow();
  });
});

describe("related numeric settings validation (#1069)", () => {
  const OLD_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it("defaults pass", () => {
    delete process.env.POLL_INTERVAL_MS;
    delete process.env.POLL_INTERVAL_MAX_MS;
    delete process.env.INDEXER_RPC_INITIAL_BACKOFF_MS;
    delete process.env.INDEXER_RPC_MAX_BACKOFF_MS;
    delete process.env.READY_MAX_POLL_AGE_MS;
    expect(() => validateConfigAtStartup()).not.toThrow();
  });

  it("POLL_INTERVAL_MS above POLL_INTERVAL_MAX_MS fails naming both", () => {
    process.env.POLL_INTERVAL_MS = "300000";
    process.env.POLL_INTERVAL_MAX_MS = "120000";
    expect(() => validateConfigAtStartup()).toThrow(/POLL_INTERVAL_MS.*POLL_INTERVAL_MAX_MS|POLL_INTERVAL_MAX_MS.*POLL_INTERVAL_MS/);
  });

  it("INDEXER_RPC_INITIAL_BACKOFF_MS above INDEXER_RPC_MAX_BACKOFF_MS fails naming both", () => {
    process.env.INDEXER_RPC_INITIAL_BACKOFF_MS = "60000";
    process.env.INDEXER_RPC_MAX_BACKOFF_MS = "1000";
    expect(() => validateConfigAtStartup()).toThrow(
      /INDEXER_RPC_INITIAL_BACKOFF_MS.*INDEXER_RPC_MAX_BACKOFF_MS|INDEXER_RPC_MAX_BACKOFF_MS.*INDEXER_RPC_INITIAL_BACKOFF_MS/,
    );
  });

  it("READY_MAX_POLL_AGE_MS not larger than POLL_INTERVAL_MS fails naming both", () => {
    process.env.POLL_INTERVAL_MS = "15000";
    process.env.READY_MAX_POLL_AGE_MS = "15000";
    expect(() => validateConfigAtStartup()).toThrow(
      /READY_MAX_POLL_AGE_MS.*POLL_INTERVAL_MS|POLL_INTERVAL_MS.*READY_MAX_POLL_AGE_MS/,
    );
  });
});
