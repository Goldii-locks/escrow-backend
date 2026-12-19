import { jest } from "@jest/globals";
import request from "supertest";
import express from "express";

const CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

const mockGetAccount = jest.fn<() => Promise<unknown>>();
const mockSimulateTransaction = jest.fn<() => Promise<unknown>>();

jest.unstable_mockModule("@stellar/stellar-sdk/rpc", () => ({
  Server: class MockServer {
    getAccount = mockGetAccount;
    simulateTransaction = mockSimulateTransaction;
  },
}));

jest.unstable_mockModule("../src/utils/logger.js", () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const { default: router } = await import("../src/routes/jobs.js");
const { resetJobContractRateLimitBuckets } = await import(
  "../src/middleware/job-contract-rate-limit.js"
);
const { jobStateCache } = await import("../src/indexer/job-state-cache.js");

const app = express();
app.use(express.json());
app.use("/api/jobs", router);

const knownContractEnvBackup = process.env.CONTRACT_ID;
beforeEach(() => {
  process.env.CONTRACT_ID = CONTRACT;
  resetJobContractRateLimitBuckets();
  jobStateCache.flushAll();
  mockGetAccount.mockReset();
  mockSimulateTransaction.mockReset();
  mockGetAccount.mockResolvedValue({
    accountId: () => "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX",
    sequenceNumber: () => "1",
    incrementSequenceNumber: () => {},
  });
});
afterAll(() => {
  if (knownContractEnvBackup === undefined) delete process.env.CONTRACT_ID;
  else process.env.CONTRACT_ID = knownContractEnvBackup;
});

describe("RPC timeout maps to 504 (#1125)", () => {
  it("returns 504 from GET /jobs/:contractId on ETIMEDOUT and does not cache it", async () => {
    mockSimulateTransaction.mockRejectedValueOnce(new Error("connect ETIMEDOUT"));
    const res = await request(app).get(`/api/jobs/${CONTRACT}`).expect(504);
    expect(res.body.success).toBe(false);
    expect(jobStateCache.has(CONTRACT)).toBe(false);
  });

  it("returns 504 from /jobs/query on ETIMEDOUT", async () => {
    mockSimulateTransaction.mockRejectedValueOnce(new Error("connect ETIMEDOUT"));
    const res = await request(app)
      .post("/api/jobs/query")
      .send({ contractId: CONTRACT, method: "is_paused" })
      .expect(504);
    expect(res.body.success).toBe(false);
  });

  it("keeps unknown contract as 404 for GET /jobs/:contractId", async () => {
    mockSimulateTransaction.mockResolvedValueOnce({ error: "no such contract: missing" });
    await request(app).get(`/api/jobs/${CONTRACT}`).expect(404);
  });
});
