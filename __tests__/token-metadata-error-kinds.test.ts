/**
 * #1078: RPC failures are reported as 502/504 and barely cached, while a
 * contract that is not a token stays a 404. Only the RPC client is mocked, so
 * the default simulator's own classification is covered too.
 */
import { jest } from "@jest/globals";
import request from "supertest";
import express from "express";

const mockSimulateTransaction = jest.fn<() => Promise<unknown>>();

jest.unstable_mockModule("@stellar/stellar-sdk/rpc", () => ({
  Server: class {
    simulateTransaction = mockSimulateTransaction;
  },
}));

jest.unstable_mockModule("../src/middleware/rateLimiter.js", () => ({
  strictLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
  walletLookupLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
  generalLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const { clearTokenMetadataCache, resolveTokenMetadata } = await import(
  "../src/utils/token-metadata.js"
);
const { default: tokenRoutes } = await import("../src/routes/tokens.js");

const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const CALLS_PER_LOOKUP = 3; // decimals(), symbol() and name()

const app = express();
app.use("/api/tokens", tokenRoutes);
const getToken = () => request(app).get(`/api/tokens/${TOKEN}`);

const missingDecimals = { error: "HostError: Error(WasmVm, MissingValue)" };

beforeEach(() => {
  clearTokenMetadataCache();
  mockSimulateTransaction.mockReset();
});

afterEach(() => {
  jest.restoreAllMocks();
  clearTokenMetadataCache();
});

describe("GET /api/tokens/:contractId failure status (#1078)", () => {
  it.each([
    ["a client timeout", new Error("timeout of 10000ms exceeded")],
    ["a timed out connection", Object.assign(new Error("connect failed"), { code: "ETIMEDOUT" })],
    ["a gateway timeout", new Error("Request failed with status code 504")],
    ["a JSON-RPC timeout object", { code: -32000, message: "request timed out" }],
  ])("returns 504 for %s", async (_label, failure) => {
    mockSimulateTransaction.mockRejectedValue(failure);
    const res = await getToken().expect(504);
    expect(res.body).toEqual({ success: false, error: "Upstream RPC timeout" });
  });

  it.each([
    ["a refused connection", new Error("connect ECONNREFUSED 127.0.0.1:8000")],
    ["an unavailable node", new Error("Request failed with status code 503")],
    ["a JSON-RPC error object", { code: -32603, message: "internal error" }],
  ])("returns 502 for %s", async (_label, failure) => {
    mockSimulateTransaction.mockRejectedValue(failure);
    const res = await getToken().expect(502);
    expect(res.body).toEqual({ success: false, error: "Upstream RPC error" });
  });

  it("returns 404 for a contract without decimals()", async () => {
    mockSimulateTransaction.mockResolvedValue(missingDecimals);
    const res = await getToken().expect(404);
    expect(res.body).toEqual({
      success: false,
      error: "Token metadata not found for this contract",
    });
  });

  it("repeats the same status from the failure cache", async () => {
    mockSimulateTransaction.mockRejectedValue(new Error("timeout of 10000ms exceeded"));
    await getToken().expect(504);
    await getToken().expect(504);
    expect(mockSimulateTransaction).toHaveBeenCalledTimes(CALLS_PER_LOOKUP);
  });
});

describe("token failure caching (#1078)", () => {
  /** Fail once, then look the token up again `seconds` later. */
  async function callsAfter(seconds: number): Promise<number> {
    const start = Date.now();
    const now = jest.spyOn(Date, "now").mockReturnValue(start);
    await expect(resolveTokenMetadata(TOKEN)).rejects.toThrow();
    now.mockReturnValue(start + seconds * 1000);
    await expect(resolveTokenMetadata(TOKEN)).rejects.toThrow();
    return mockSimulateTransaction.mock.calls.length;
  }

  it("retries an upstream failure after a few seconds", async () => {
    mockSimulateTransaction.mockRejectedValue(new Error("timeout of 10000ms exceeded"));
    expect(await callsAfter(6)).toBe(2 * CALLS_PER_LOOKUP);
  });

  it("keeps an invalid token cached for longer", async () => {
    mockSimulateTransaction.mockResolvedValue(missingDecimals);
    expect(await callsAfter(6)).toBe(CALLS_PER_LOOKUP);
  });
});
