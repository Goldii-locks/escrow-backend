import { jest } from "@jest/globals";
import { globalCors } from "../src/middleware/global-cors.js";
import request from "supertest";
import express from "express";
import { autoAuth } from "./helpers/api-key-helper.js";
import { testAddress, tokenVecScVal } from "./helpers/scval-fixtures.js";
import { truncateForLog } from "../src/utils/log-redaction.js";
import { resetJobWhitelistRateLimitBuckets } from "../src/middleware/job-contract-rate-limit.js";

const TOKEN1 = testAddress(11);
const TOKEN2 = testAddress(12);
const TOKENA = testAddress(13);
const TOKEN_A = testAddress(17);
const TOKEN_B = testAddress(18);
const TOKEN_C = testAddress(19);
const TOKEN_X = testAddress(20);
const VALID_CONTRACT =
  "CARZQMYKDGA4TTIE2XBDJ42EX27VYLLJGGG4WGUIXXWIVHPDTX3UCLJA";

const mockGetAccount = jest.fn<() => Promise<unknown>>();
const mockSimulateTransaction = jest.fn<() => Promise<unknown>>();

const mockLoggerInfo = jest.fn();
const mockLoggerWarn = jest.fn();
const mockLoggerError = jest.fn();
const mockLoggerDebug = jest.fn();

jest.unstable_mockModule("../src/utils/logger.js", () => ({
  default: {
    info: mockLoggerInfo,
    warn: mockLoggerWarn,
    error: mockLoggerError,
    debug: mockLoggerDebug,
  },
}));

jest.unstable_mockModule("@stellar/stellar-sdk/rpc", () => ({
  Server: class MockServer {
    getAccount = mockGetAccount;
    simulateTransaction = mockSimulateTransaction;
  },
}));

const { default: router, resetWhitelistCache } = await import("../src/routes/jobs.js");

function buildApp() {
  const app = express();
  app.use(globalCors());

  app.use(express.json());
  app.use(autoAuth);
  app.use("/api/jobs", router);
  return app;
}

// #1091 known-contract gate: declare the fixture contract as served by this
// deployment so requests reach the route under test instead of the 404 the
// gate returns for contracts this deployment does not serve.
const knownContractEnvBackup = process.env.CONTRACT_ID;
beforeEach(() => {
  process.env.CONTRACT_ID = VALID_CONTRACT;
});
afterAll(() => {
  if (knownContractEnvBackup === undefined) delete process.env.CONTRACT_ID;
  else process.env.CONTRACT_ID = knownContractEnvBackup;
});

describe("GET /api/jobs/:contractId/whitelist", () => {
  const originalApiKey = process.env.API_KEY;
  const originalMax = process.env.JOB_WHITELIST_RATE_MAX;
  const originalWindow = process.env.JOB_WHITELIST_RATE_WINDOW_MS;
  const originalAllowedOrigins = process.env.ALLOWED_ORIGINS;

  beforeEach(() => {
    mockGetAccount.mockReset();
    mockSimulateTransaction.mockReset();
    mockLoggerInfo.mockReset();
    mockLoggerWarn.mockReset();
    mockLoggerError.mockReset();
    mockLoggerDebug.mockReset();
    resetJobWhitelistRateLimitBuckets();
    resetWhitelistCache();

    delete process.env.JOB_WHITELIST_RATE_MAX;
    delete process.env.JOB_WHITELIST_RATE_WINDOW_MS;
    delete process.env.ALLOWED_ORIGINS;

    mockGetAccount.mockResolvedValue({
      accountId: () =>
        "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX",
      sequenceNumber: () => "123456789",
      incrementSequenceNumber: () => {},
    });
  });

  afterAll(() => {
    if (originalApiKey === undefined) {
      delete process.env.API_KEY;
    } else {
      process.env.API_KEY = originalApiKey;
    }
    if (originalMax === undefined) {
      delete process.env.JOB_WHITELIST_RATE_MAX;
    } else {
      process.env.JOB_WHITELIST_RATE_MAX = originalMax;
    }
    if (originalWindow === undefined) {
      delete process.env.JOB_WHITELIST_RATE_WINDOW_MS;
    } else {
      process.env.JOB_WHITELIST_RATE_WINDOW_MS = originalWindow;
    }
    if (originalAllowedOrigins === undefined) {
      delete process.env.ALLOWED_ORIGINS;
    } else {
      process.env.ALLOWED_ORIGINS = originalAllowedOrigins;
    }
  });

  // --- ISSUE #88 / #89: Schema validation and Stellar address format ---
  describe("Schema and Stellar address validation (Issues #88, #89)", () => {
    it("returns 400 for a garbage contractId", async () => {
      const res = await request(buildApp())
        .get("/api/jobs/not-a-valid-contract/whitelist")
        .expect(400);

      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe("ValidationError");
      expect(res.body.details).toEqual([
        {
          field: "contractId",
          message: "contractId must be a valid Stellar contract address (C...)",
        },
      ]);
    });

    it("returns 400 for an invalid contractId string", async () => {
      const res = await request(buildApp())
        .get("/api/jobs/123/whitelist")
        .expect(400);

      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe("ValidationError");
      expect(res.body.details[0].message).toBe(
        "contractId must be a valid Stellar contract address (C...)",
      );
    });

    it("returns 400 for a Stellar account address used as contractId", async () => {
      const res = await request(buildApp())
        .get(
          "/api/jobs/GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX/whitelist"
        )
        .expect(400);

      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe("ValidationError");
      expect(res.body.details[0].message).toMatch(/valid Stellar contract address/i);
    });

    it("returns 400 for a contractId that is too short", async () => {
      const short = "C" + "A".repeat(40);
      const res = await request(buildApp())
        .get(`/api/jobs/${short}/whitelist`)
        .expect(400);

      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe("ValidationError");
      expect(res.body.details[0].message).toMatch(/valid Stellar contract address/i);
    });

    it("returns 400 for a contractId that is too long", async () => {
      const long = "C" + "A".repeat(60);
      const res = await request(buildApp())
        .get(`/api/jobs/${long}/whitelist`)
        .expect(400);

      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe("ValidationError");
      expect(res.body.details[0].message).toMatch(/valid Stellar contract address/i);
    });

    it("returns standardised error shape for all invalid contractId inputs", async () => {
      const res = await request(buildApp())
        .get("/api/jobs/bad/whitelist")
        .expect(400);

      expect(res.body).toMatchObject({ success: false, error: expect.any(String) });
    });

    it("does not return 400 for a syntactically valid contractId", async () => {
      mockSimulateTransaction.mockResolvedValue({
        error: "contract not found on network",
      });

      const res = await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}/whitelist`);
      expect(res.status).not.toBe(400);
    });
  });

  // --- ISSUE #45: Standardize Responses and HTTP Codes ---
  describe("Standard Responses and HTTP Codes (Issue #45)", () => {
    // Public on-chain read; the browser cannot hold a secret, so no API key
    // is required whether or not one is configured (#693).
    it("returns 200 when API_KEY is configured and the header is missing", async () => {
      process.env.API_KEY = "secret-key";
      mockSimulateTransaction.mockResolvedValue({ result: { retval: tokenVecScVal() } });

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(200);

      expect(res.body).toEqual({ success: true, data: { tokens: [] } });
      // Read-only simulation uses a local account: no getAccount RPC (#616).
      expect(mockGetAccount).not.toHaveBeenCalled();
    });

    it("ignores a wrong x-api-key header instead of rejecting it", async () => {
      process.env.API_KEY = "secret-key";
      mockSimulateTransaction.mockResolvedValue({ result: { retval: tokenVecScVal() } });

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .set("x-api-key", "wrong-key")
        .expect(200);

      expect(res.body).toEqual({ success: true, data: { tokens: [] } });
    });

    it("returns 200 when API_KEY is not set", async () => {
      delete process.env.API_KEY;
      mockSimulateTransaction.mockResolvedValue({ result: { retval: tokenVecScVal() } });

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(200);

      expect(res.body).toEqual({ success: true, data: { tokens: [] } });
      // Read-only simulation uses a local account: no getAccount RPC (#616).
      expect(mockGetAccount).not.toHaveBeenCalled();
    });

    it("returns 404 when simulation reports the contract/job was not found", async () => {
      mockSimulateTransaction.mockResolvedValue({
        error: "contract not found on network",
      });

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(404);

      expect(res.body).toEqual({ success: false, error: "Job not found" });
    });

    it("returns empty tokens list (200 OK) for an uninitialized contract (contract error #2)", async () => {
      mockSimulateTransaction.mockResolvedValue({
        error: "contract error #2",
      });

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(200);

      expect(res.body).toEqual({ success: true, data: { tokens: [] } });
    });

    it("returns 200 with tokens list on success", async () => {
      const vec = tokenVecScVal(TOKEN1, TOKEN2);
      mockSimulateTransaction.mockResolvedValue({
        result: { retval: vec },
      });

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(200);

      expect(res.body).toEqual({
        success: true,
        data: { tokens: [TOKEN1, TOKEN2] },
      });
    });

    it("returns 500 for unexpected simulation failures", async () => {
      mockSimulateTransaction.mockResolvedValue({
        error: "host unreachable",
      });

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(500);

      expect(res.body).toEqual({ success: false, error: "Internal server error" });
    });
  });

  // --- ISSUE #46: CORS and Security Headers ---
  describe("CORS and Security Headers (Issue #46)", () => {
    it("withholds CORS headers for requests from unauthorized origins", async () => {
      process.env.ALLOWED_ORIGINS = "https://trusted.example.com";

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .set("Origin", "https://evil.example.com");

      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    });

    it("allows trusted origins and sets CORS response headers", async () => {
      process.env.ALLOWED_ORIGINS = "https://trusted.example.com";

      const vec = tokenVecScVal();
      mockSimulateTransaction.mockResolvedValue({ result: { retval: vec } });

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .set("Origin", "https://trusted.example.com")
        .expect(200);

      expect(res.headers["access-control-allow-origin"]).toBe(
        "https://trusted.example.com"
      );
      expect(res.headers.vary).toContain("Origin");
    });

    it("applies security headers on whitelist response", async () => {
      const vec = tokenVecScVal();
      mockSimulateTransaction.mockResolvedValue({ result: { retval: vec } });

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(200);

      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["x-frame-options"]).toBe("DENY");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.headers["content-security-policy"]).toBe("default-src 'none'");
    });
  });

  // --- ISSUE #90: Custom Rate Limiting ---
  describe("Custom Rate Limiting (Issue #90)", () => {
    it("allows requests up to the configured threshold", async () => {
      process.env.JOB_WHITELIST_RATE_MAX = "2";
      const vec = tokenVecScVal();
      mockSimulateTransaction.mockResolvedValue({ result: { retval: vec } });

      const app = buildApp();
      for (let i = 0; i < 2; i++) {
        const res = await request(app).get(`/api/jobs/${VALID_CONTRACT}/whitelist`).expect(200);
        expect(res.headers["x-ratelimit-limit"]).toBe("2");
      }
    });

    it("returns 429 once the threshold is exceeded", async () => {
      process.env.JOB_WHITELIST_RATE_MAX = "2";
      const vec = tokenVecScVal();
      mockSimulateTransaction.mockResolvedValue({ result: { retval: vec } });

      const app = buildApp();
      for (let i = 0; i < 2; i++) {
        await request(app).get(`/api/jobs/${VALID_CONTRACT}/whitelist`);
      }

      const res = await request(app)
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(429);

      expect(res.body).toEqual({
        success: false,
        error: "Too many requests, please try again later",
      });
      expect(res.headers["x-ratelimit-remaining"]).toBe("0");
    });

    it("decrements X-RateLimit-Remaining with each request", async () => {
      process.env.JOB_WHITELIST_RATE_MAX = "3";
      const vec = tokenVecScVal();
      mockSimulateTransaction.mockResolvedValue({ result: { retval: vec } });

      const app = buildApp();
      const r1 = await request(app).get(`/api/jobs/${VALID_CONTRACT}/whitelist`).expect(200);
      const r2 = await request(app).get(`/api/jobs/${VALID_CONTRACT}/whitelist`).expect(200);
      const r3 = await request(app).get(`/api/jobs/${VALID_CONTRACT}/whitelist`).expect(200);

      expect(r1.headers["x-ratelimit-remaining"]).toBe("2");
      expect(r2.headers["x-ratelimit-remaining"]).toBe("1");
      expect(r3.headers["x-ratelimit-remaining"]).toBe("0");
    });

    it("sets X-RateLimit-Reset as a Unix timestamp in the future", async () => {
      const vec = tokenVecScVal();
      mockSimulateTransaction.mockResolvedValue({ result: { retval: vec } });

      const before = Math.floor(Date.now() / 1000);
      const res = await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}/whitelist`).expect(200);
      const reset = Number(res.headers["x-ratelimit-reset"]);

      expect(reset).toBeGreaterThanOrEqual(before);
    });
  });

  // --- ISSUE #33: Robust try-catch wrapper ---
  describe("Robust try-catch wrapper (Issue #33)", () => {
    it("returns generic 500 without leaking the raw RPC error string", async () => {
      mockSimulateTransaction.mockResolvedValue({
        error: "soroban rpc internal: secret host detail at 10.0.0.1",
      });

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(500);

      expect(res.body).toEqual({ success: false, error: "Internal server error" });
      expect(JSON.stringify(res.body)).not.toContain("10.0.0.1");
      expect(JSON.stringify(res.body)).not.toContain("soroban rpc internal");
    });

    it("returns generic 500 without leaking the thrown exception message", async () => {
      mockSimulateTransaction.mockRejectedValue(
        new Error("DB connection string: postgres://admin:password@localhost/prod")
      );

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(500);

      expect(res.body).toEqual({ success: false, error: "Internal server error" });
      expect(JSON.stringify(res.body)).not.toContain("postgres://");
      expect(JSON.stringify(res.body)).not.toContain("password");
    });

    it("does not include stack trace markers in the 500 response body", async () => {
      const errWithStack = new Error("some internal failure");
      mockSimulateTransaction.mockRejectedValue(errWithStack);

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(500);

      const body = JSON.stringify(res.body);
      expect(body).not.toMatch(/at Object\./);
      expect(body).not.toMatch(/\s+at\s+\w/);
      expect(body).not.toContain(".ts:");
      expect(body).not.toContain(".js:");
    });

    it("returns generic 500 when retval is missing from a successful simulation", async () => {
      mockSimulateTransaction.mockResolvedValue({ result: {} });

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(500);

      expect(res.body).toEqual({ success: false, error: "Internal server error" });
    });

    it("catches errors thrown before the RPC call and returns clean 500", async () => {
      mockGetAccount.mockRejectedValue(new Error("account fetch failed: internal token expired"));

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(500);

      expect(res.body).toEqual({ success: false, error: "Internal server error" });
      expect(JSON.stringify(res.body)).not.toContain("account fetch failed");
    });

    it("still returns 401 for auth errors thrown during RPC (not swallowed by outer catch)", async () => {
      mockSimulateTransaction.mockRejectedValue(new Error("unauthorized: invalid authentication"));

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(401);

      expect(res.body).toEqual({ success: false, error: "Unauthorized" });
    });

    it("still returns 404 for not-found errors thrown during RPC (not swallowed by outer catch)", async () => {
      mockSimulateTransaction.mockRejectedValue(new Error("contract not found on chain"));

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(404);

      expect(res.body).toEqual({ success: false, error: "Job not found" });
    });

    it("response body contains only success flag and error string — no stack or extra fields", async () => {
      mockSimulateTransaction.mockRejectedValue(new Error("unexpected"));

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(500);

      expect(Object.keys(res.body)).toEqual(["success", "error"]);
      expect(res.body.success).toBe(false);
      expect(typeof res.body.error).toBe("string");
    });
  });

  // --- ISSUE #49: Zod schema middleware validation ---
  describe("Zod schema middleware validation (Issue #49)", () => {
    // ── Invalid contractId formats ────────────────────────────────────────

    it("returns 400 with a field-level error for a completely invalid contractId", async () => {
      const res = await request(buildApp())
        .get("/api/jobs/not-a-contract/whitelist")
        .expect(400);

      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe("ValidationError");
      expect(res.body.details[0].field).toBe("contractId");
      expect(res.body.details[0].message).toMatch(/valid Stellar contract address/i);
    });

    it("returns 400 when contractId is a Stellar account address (G…)", async () => {
      const res = await request(buildApp())
        .get(
          "/api/jobs/GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX/whitelist"
        )
        .expect(400);

      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe("ValidationError");
      expect(res.body.details[0].field).toBe("contractId");
      expect(res.body.details[0].message).toMatch(/valid Stellar contract address/i);
    });

    it("returns 400 when contractId is too short (< 56 chars)", async () => {
      const short = "C" + "A".repeat(40); // 41 chars
      const res = await request(buildApp())
        .get(`/api/jobs/${short}/whitelist`)
        .expect(400);

      expect(res.body.success).toBe(false);
      expect(res.body.details[0].field).toBe("contractId");
    });

    it("returns 400 when contractId is too long (> 56 chars)", async () => {
      const long = "C" + "A".repeat(60); // 61 chars
      const res = await request(buildApp())
        .get(`/api/jobs/${long}/whitelist`)
        .expect(400);

      expect(res.body.success).toBe(false);
      expect(res.body.details[0].field).toBe("contractId");
    });

    it("returns 400 for a contractId with an invalid Stellar checksum", async () => {
      // Change the last character; it must differ from the original.
      const last = VALID_CONTRACT.slice(-1);
      const invalidChecksum = VALID_CONTRACT.slice(0, -1) + (last === "A" ? "B" : "A");
      const res = await request(buildApp())
        .get(`/api/jobs/${invalidChecksum}/whitelist`)
        .expect(400);

      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe("ValidationError");
      expect(res.body.details[0].field).toBe("contractId");
      expect(res.body.details[0].message).toMatch(/valid Stellar contract address/i);
    });

    it("returns 400 for an empty-looking contractId segment", async () => {
      const res = await request(buildApp())
        .get("/api/jobs/INVALID/whitelist")
        .expect(400);

      expect(res.body.success).toBe(false);
      expect(res.body.details[0].field).toBe("contractId");
    });

    // ── Response shape assertions ─────────────────────────────────────────

    it("error body has exactly {success, error, message, details} keys — no extra fields", async () => {
      const res = await request(buildApp())
        .get("/api/jobs/bad-id/whitelist")
        .expect(400);

      expect(Object.keys(res.body).sort()).toEqual([
        "details",
        "error",
        "message",
        "success",
      ]);
      expect(res.body.success).toBe(false);
      expect(typeof res.body.error).toBe("string");
    });

    it("error message is a non-empty string (not an array or object)", async () => {
      const res = await request(buildApp())
        .get("/api/jobs/bad-id/whitelist")
        .expect(400);

      expect(typeof res.body.error).toBe("string");
      expect(res.body.error.length).toBeGreaterThan(0);
      expect(typeof res.body.message).toBe("string");
      expect(res.body.message.length).toBeGreaterThan(0);
    });

    it("error details carry the field name for easy client-side parsing", async () => {
      const res = await request(buildApp())
        .get("/api/jobs/bad-id/whitelist")
        .expect(400);

      // The middleware reports each Zod issue as {field, message}
      expect(res.body.details[0].field).toBe("contractId");
      expect(res.body.details[0].message).toMatch(/contractId/);
    });

    // ── Valid contractId passes Zod and reaches the route handler ─────────

    it("does NOT return 400 for a syntactically valid contractId", async () => {
      const vec = tokenVecScVal();
      mockSimulateTransaction.mockResolvedValue({ result: { retval: vec } });

      const res = await request(buildApp()).get(
        `/api/jobs/${VALID_CONTRACT}/whitelist`
      );

      expect(res.status).not.toBe(400);
    });

    it("Zod middleware runs before the route handler (RPC is never called on invalid input)", async () => {
      await request(buildApp())
        .get("/api/jobs/INVALID_ID/whitelist")
        .expect(400);

      expect(mockGetAccount).not.toHaveBeenCalled();
      expect(mockSimulateTransaction).not.toHaveBeenCalled();
    });
  });

  // --- ISSUE #50: Node-Cache in-memory caching ---
  describe("Node-Cache in-memory caching (Issue #50)", () => {
    it("returns tokens from RPC on first request", async () => {
      const vec = tokenVecScVal(TOKENA);
      mockSimulateTransaction.mockResolvedValue({ result: { retval: vec } });

      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(200);

      expect(res.body.data.tokens).toEqual([TOKENA]);
      expect(mockSimulateTransaction).toHaveBeenCalledTimes(1);
    });

    it("serves subsequent requests from cache without calling RPC again", async () => {
      const vec = tokenVecScVal(TOKENA);
      mockSimulateTransaction.mockResolvedValue({ result: { retval: vec } });

      const app = buildApp();
      await request(app).get(`/api/jobs/${VALID_CONTRACT}/whitelist`).expect(200);
      await request(app).get(`/api/jobs/${VALID_CONTRACT}/whitelist`).expect(200);

      // RPC only called once; second hit served from cache
      expect(mockSimulateTransaction).toHaveBeenCalledTimes(1);
    });

    it("returns cached tokens correctly on cache hit", async () => {
      const vec = tokenVecScVal(TOKEN1, TOKEN2);
      mockSimulateTransaction.mockResolvedValue({ result: { retval: vec } });

      const app = buildApp();
      await request(app).get(`/api/jobs/${VALID_CONTRACT}/whitelist`);
      const cached = await request(app)
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(200);

      expect(cached.body).toEqual({ success: true, data: { tokens: [TOKEN1, TOKEN2] } });
    });

    it("deduplicates concurrent whitelist requests with one RPC call", async () => {
      const vec = tokenVecScVal(TOKEN1, TOKEN2);
      mockSimulateTransaction.mockResolvedValue({ result: { retval: vec } });

      const app = buildApp();
      const requests = await Promise.all([
        request(app).get(`/api/jobs/${VALID_CONTRACT}/whitelist`),
        request(app).get(`/api/jobs/${VALID_CONTRACT}/whitelist`),
      ]);

      expect(requests[0].status).toBe(200);
      expect(requests[1].status).toBe(200);
      expect(requests[0].body).toEqual({ success: true, data: { tokens: [TOKEN1, TOKEN2] } });
      expect(requests[1].body).toEqual({ success: true, data: { tokens: [TOKEN1, TOKEN2] } });
      expect(mockSimulateTransaction).toHaveBeenCalledTimes(1);
    });

    it("caches different contractIds independently", async () => {
      const SECOND_CONTRACT =
        "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

      const vec1 = tokenVecScVal(TOKEN_A);
      const vec2 = tokenVecScVal(TOKEN_B);
      mockSimulateTransaction
        .mockResolvedValueOnce({ result: { retval: vec1 } })
        .mockResolvedValueOnce({ result: { retval: vec2 } });

      const app = buildApp();
      const r1 = await request(app).get(`/api/jobs/${VALID_CONTRACT}/whitelist`).expect(200);
      // #1091: the known-contract gate serves the configured contract; switch
      // the configured id for the second request so it also reaches the route.
      process.env.CONTRACT_ID = SECOND_CONTRACT;
      const r2 = await request(app).get(`/api/jobs/${SECOND_CONTRACT}/whitelist`).expect(200);

      expect(r1.body.data.tokens).toEqual([TOKEN_A]);
      expect(r2.body.data.tokens).toEqual([TOKEN_B]);
      expect(mockSimulateTransaction).toHaveBeenCalledTimes(2);
    });

    it("caches empty token list for uninitialized contracts", async () => {
      mockSimulateTransaction.mockResolvedValue({ error: "contract error #2" });

      const app = buildApp();
      await request(app).get(`/api/jobs/${VALID_CONTRACT}/whitelist`);
      const cached = await request(app)
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(200);

      expect(cached.body).toEqual({ success: true, data: { tokens: [] } });
      expect(mockSimulateTransaction).toHaveBeenCalledTimes(1);
    });
  });

  // --- ISSUE #48 / #1130 / #1132: Winston Logger Traces ---
  // The route no longer logs its own per-request entry line (#1130: it ran
  // before contractId validation and duplicated the request logger's URL;
  // #1132: every remaining per-request info line here was redundant with
  // the request logger's single end-of-request line, which now carries
  // cache/RPC source via res.locals.cacheSource instead). What's left at
  // info is 401/404/5xx outcomes; successful fetches now log at debug only.
  describe("Winston Logger Traces (Issue #48, #1130, #1132)", () => {
    it("does not log an entry line before validation (#1130)", async () => {
      await request(buildApp())
        .get("/api/jobs/not-a-valid-contract/whitelist")
        .expect(400);

      expect(mockLoggerInfo).not.toHaveBeenCalledWith(
        "Fetching whitelisted tokens",
        expect.anything(),
      );
      expect(mockLoggerWarn).toHaveBeenCalledWith("Invalid contractId provided", {
        contractId: truncateForLog("not-a-valid-contract"),
      });
    });

    it("does not log an unauthorized warning for key-less requests (#693)", async () => {
      process.env.API_KEY = "secret-key";
      mockSimulateTransaction.mockResolvedValue({ result: { retval: tokenVecScVal() } });

      await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(200);

      expect(mockLoggerWarn).not.toHaveBeenCalledWith("Unauthorized request", expect.anything());
    });

    it("logs warn with contractId when contract/job is not found", async () => {
      mockSimulateTransaction.mockResolvedValue({
        error: "contract not found on network",
      });

      await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(404);

      expect(mockLoggerWarn).toHaveBeenCalledWith("Job not found", {
        contractId: VALID_CONTRACT,
      });
    });

    it("logs tokenCount: 0 at debug for uninitialized contract (contract error #2), not info", async () => {
      mockSimulateTransaction.mockResolvedValue({ error: "contract error #2" });

      await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(200);

      expect(mockLoggerDebug).toHaveBeenCalledWith(
        "Whitelisted tokens fetched successfully",
        { contractId: VALID_CONTRACT, tokenCount: 0 }
      );
      expect(mockLoggerInfo).not.toHaveBeenCalledWith(
        "Whitelisted tokens fetched successfully",
        expect.anything(),
      );
    });

    it("logs error with contractId and error message on simulation failure", async () => {
      mockSimulateTransaction.mockResolvedValue({ error: "host unreachable" });

      await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(500);

      expect(mockLoggerError).toHaveBeenCalledWith(
        "Failed to fetch whitelisted tokens",
        { contractId: VALID_CONTRACT, error: "host unreachable" }
      );
    });

    it("logs contractId and correct tokenCount at debug on successful fetch, not info", async () => {
      const vec = tokenVecScVal(TOKEN_A, TOKEN_B, TOKEN_C);
      mockSimulateTransaction.mockResolvedValue({ result: { retval: vec } });

      await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(200);

      expect(mockLoggerDebug).toHaveBeenCalledWith(
        "Whitelisted tokens fetched successfully",
        { contractId: VALID_CONTRACT, tokenCount: 3 }
      );
      expect(mockLoggerInfo).not.toHaveBeenCalledWith(
        "Whitelisted tokens fetched successfully",
        expect.anything(),
      );
    });

    it("logs error with contractId when retval is missing from result", async () => {
      mockSimulateTransaction.mockResolvedValue({ result: {} });

      await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(500);

      expect(mockLoggerError).toHaveBeenCalledWith(
        "Failed to fetch whitelisted tokens",
        { contractId: VALID_CONTRACT, error: "unexpected empty retval" }
      );
    });

    it("logs error with contractId and message when an exception is thrown", async () => {
      mockSimulateTransaction.mockRejectedValue(new Error("Network exploded"));

      await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(500);

      expect(mockLoggerError).toHaveBeenCalledWith(
        "Failed to fetch whitelisted tokens",
        { contractId: VALID_CONTRACT, error: "Network exploded" }
      );
    });

    it("debug success log metadata is JSON-serializable and contains the required tracking fields", async () => {
      const vec = tokenVecScVal(TOKEN_X);
      mockSimulateTransaction.mockResolvedValue({ result: { retval: vec } });

      await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}/whitelist`)
        .expect(200);

      const debugCalls = mockLoggerDebug.mock.calls as Array<[string, Record<string, unknown>]>;
      const successCall = debugCalls.find(([msg]) => msg === "Whitelisted tokens fetched successfully");
      expect(successCall).toBeDefined();

      const [, meta] = successCall!;
      expect(() => JSON.stringify(meta)).not.toThrow();
      expect(meta).toMatchObject({ contractId: VALID_CONTRACT, tokenCount: 1 });
    });

    it("sets res.locals.cacheSource instead of logging a separate cache-hit info line (#1132)", async () => {
      mockSimulateTransaction.mockResolvedValue({ result: { retval: tokenVecScVal() } });

      const app = buildApp();
      await request(app).get(`/api/jobs/${VALID_CONTRACT}/whitelist`).expect(200);
      await request(app).get(`/api/jobs/${VALID_CONTRACT}/whitelist`).expect(200);

      expect(mockLoggerInfo).not.toHaveBeenCalledWith(
        expect.stringContaining("served from cache"),
        expect.anything(),
      );
    });
  });

  describe("escrow-factory allowlist", () => {
    const FACTORY = "CAVM6I3Z7AEWISCCRIC3PPLURGINAIUB45EFJ5DUENQEH4334JBFS4Y3";
    const calledMethod = () => {
      const tx = (mockSimulateTransaction.mock.calls[0] as unknown[])[0] as {
        operations: Array<{ func: { invokeContract: { functionName: unknown } } }>;
      };
      // SDK v17: union arms and struct fields are properties, not methods.
      return String(tx.operations[0].func.invokeContract.functionName);
    };

    afterEach(() => {
      delete process.env.FACTORY_CONTRACT_ID;
    });

    it("reads get_allowed_tokens when the contract is the configured factory", async () => {
      process.env.FACTORY_CONTRACT_ID = FACTORY;
      mockSimulateTransaction.mockResolvedValue({ result: { retval: tokenVecScVal() } });

      await request(buildApp()).get(`/api/jobs/${FACTORY}/whitelist`).expect(200);

      expect(calledMethod()).toBe("get_allowed_tokens");
    });

    it("keeps get_whitelisted_tokens for escrow contracts", async () => {
      process.env.FACTORY_CONTRACT_ID = FACTORY;
      mockSimulateTransaction.mockResolvedValue({ result: { retval: tokenVecScVal() } });

      await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}/whitelist`).expect(200);

      expect(calledMethod()).toBe("get_whitelisted_tokens");
    });
  });
});
