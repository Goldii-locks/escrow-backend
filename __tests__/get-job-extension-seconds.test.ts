import { jest } from "@jest/globals";
import request from "supertest";
import express from "express";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { jobScVal, CLIENT, FREELANCER, ARBITER, TOKEN } from "./helpers/scval-fixtures.js";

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

function escrowStateRetval(extensionSeconds: number[]) {
  const job = {
    client: new Address(CLIENT).toScVal(),
    freelancer: new Address(FREELANCER).toScVal(),
    arbiter: new Address(ARBITER).toScVal(),
    token: new Address(TOKEN).toScVal(),
    funded: xdr.ScVal.scvBool(true),
    auto_release_seconds: nativeToScVal(3600n, { type: "u64" }),
    milestones: xdr.ScVal.scvVec(
      extensionSeconds.map((_, i) =>
        nativeToScVal({
          amount: nativeToScVal(100n, { type: "i128" }),
          status: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Delivered")]),
          released_amount: nativeToScVal(0n, { type: "i128" }),
          delivered_at: nativeToScVal(1000n, { type: "u64" }),
          funded: xdr.ScVal.scvBool(true),
        }),
      ),
    ),
  };

  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("job"), val: nativeToScVal(job) }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("milestone_timing"),
      val: xdr.ScVal.scvVec(
        extensionSeconds.map((ext) =>
          nativeToScVal({
            extension_seconds: nativeToScVal(BigInt(ext), { type: "u64" }),
          }),
        ),
      ),
    }),
  ]);
}

describe("GET /api/jobs/:contractId milestone extensionSeconds (#1158)", () => {
  it("includes extensionSeconds per milestone (0 when none) and exposes extended deadline inputs", async () => {
    mockSimulateTransaction.mockResolvedValue({ result: { retval: escrowStateRetval([0, 86400]) } });

    const res = await request(app).get(`/api/jobs/${CONTRACT}`).expect(200);
    const milestones = res.body.data.milestones;
    expect(milestones[0].extensionSeconds).toBe(0);
    expect(milestones[1].extensionSeconds).toBe(86400);

    // Claim deadline is deliveredAt + autoReleaseSeconds + extensionSeconds.
    const autoReleaseSeconds = res.body.data.autoReleaseSeconds;
    const claimDeadline = (i: number) =>
      milestones[i].deliveredAt + autoReleaseSeconds + milestones[i].extensionSeconds;
    expect(claimDeadline(0)).toBe(1000 + 3600 + 0);
    expect(claimDeadline(1)).toBe(1000 + 3600 + 86400);
    expect(claimDeadline(1)).toBeGreaterThan(claimDeadline(0));
  });
});
