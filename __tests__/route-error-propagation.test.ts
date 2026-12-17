/**
 * #1086: unexpected route errors reach globalErrorHandler, which reports them
 * once and answers with the generic 500 body.
 */
import { jest } from "@jest/globals";
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
const mockCaptureError = jest.fn();
const mockResolveTokenMetadata = jest.fn<(contractId: string) => Promise<unknown>>();
const passThrough = (_req: unknown, _res: unknown, next: () => void) => next();

jest.unstable_mockModule("../src/utils/logger.js", () => ({ default: mockLogger }));
jest.unstable_mockModule("../src/utils/error-reporting.js", () => ({
  captureError: mockCaptureError,
}));
jest.unstable_mockModule("../src/middleware/rateLimiter.js", () => ({
  strictLimiter: passThrough,
  walletLookupLimiter: passThrough,
  generalLimiter: passThrough,
}));
const actualTokenMetadata = await import("../src/utils/token-metadata.js");
jest.unstable_mockModule("../src/utils/token-metadata.js", () => ({
  ...actualTokenMetadata,
  resolveTokenMetadata: mockResolveTokenMetadata,
}));

const { globalErrorHandler } = await import("../src/middleware/error-handler.js");
const { default: jobRoutes } = await import("../src/routes/jobs.js");
const { default: walletRoutes } = await import("../src/routes/wallets.js");
const { default: tokenRoutes } = await import("../src/routes/tokens.js");
const { default: statsRoutes } = await import("../src/routes/stats.js");
const { initSchema, resetPlatformStatsCache, setDb } = await import("../src/indexer/db.js");

const WALLET = "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX";
const MASKED_WALLET = "GAOD…VZRX";
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

const app = express();
app.use("/api/jobs", jobRoutes);
app.use("/api/wallets", walletRoutes);
app.use("/api/tokens", tokenRoutes);
app.use("/api/stats", statsRoutes);
app.use(globalErrorHandler);

beforeEach(() => {
  jest.clearAllMocks();
  resetPlatformStatsCache();
  // Every query on a closed database throws.
  const closedDb = new Database(":memory:");
  closedDb.close();
  setDb(closedDb);
  mockResolveTokenMetadata.mockReset();
  mockResolveTokenMetadata.mockRejectedValue(new Error("secret internal detail"));
});

afterAll(() => {
  setDb(new Database(":memory:"));
  initSchema();
});

describe("unexpected route errors (#1086)", () => {
  it.each([
    ["by-wallet", `/api/jobs/by-wallet/${WALLET}`, { address: MASKED_WALLET }],
    ["wallet activity", `/api/wallets/${WALLET}/activity`, { address: MASKED_WALLET }],
    ["tokens", `/api/tokens/${TOKEN}`, { contractId: TOKEN }],
    ["stats", "/api/stats", {}],
  ])("%s: reports the error once and returns the generic 500", async (_name, path, context) => {
    const res = await request(app).get(path).expect(500);

    expect(res.body).toEqual({ success: false, error: "Internal server error" });
    expect(mockCaptureError).toHaveBeenCalledTimes(1);
    expect(mockCaptureError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.any(String) }), // errors from native modules can come from another realm
      expect.objectContaining({
        method: "GET",
        tags: { source: "globalErrorHandler" },
        extra: expect.objectContaining({ operation: expect.any(String), ...context }),
      }),
    );
    expect(mockLogger.error).toHaveBeenCalledTimes(1);
    expect(mockLogger.error).toHaveBeenCalledWith(
      "Unhandled error",
      expect.objectContaining(context),
    );
  });

  it("never logs or reports a full wallet address", async () => {
    await request(app).get(`/api/jobs/by-wallet/${WALLET}`).expect(500);
    await request(app).get(`/api/wallets/${WALLET}/activity`).expect(500);

    expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain(WALLET);
    expect(JSON.stringify(mockCaptureError.mock.calls)).not.toContain(WALLET);
  });

  it("still maps TokenMetadataError to 404 without reporting it", async () => {
    mockResolveTokenMetadata.mockRejectedValue(
      Object.create(actualTokenMetadata.TokenMetadataError.prototype) as Error,
    );

    const res = await request(app).get(`/api/tokens/${TOKEN}`).expect(404);

    expect(res.body).toEqual({
      success: false,
      error: "Token metadata not found for this contract",
    });
    expect(mockCaptureError).not.toHaveBeenCalled();
  });
});
