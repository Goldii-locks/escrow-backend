import { jest } from "@jest/globals";
import request from "supertest";
import express from "express";
import { jobScVal } from "./helpers/scval-fixtures.js";

const mockGetAccount = jest.fn<() => Promise<unknown>>();
const mockSimulateTransaction = jest.fn<() => Promise<unknown>>();

jest.unstable_mockModule("@stellar/stellar-sdk/rpc", () => ({
  Server: class MockServer {
    getAccount = mockGetAccount;
    simulateTransaction = mockSimulateTransaction;
  },
}));

const { default: router } = await import("../src/routes/jobs.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/jobs", router);
  return app;
}

const VALID_CONTRACT = "CARZQMYKDGA4TTIE2XBDJ42EX27VYLLJGGG4WGUIXXWIVHPDTX3UCLJA";
const envBackup = process.env.CONTRACT_ID;
beforeEach(() => {
  process.env.CONTRACT_ID = VALID_CONTRACT;
  mockGetAccount.mockReset();
  mockSimulateTransaction.mockReset();
  mockGetAccount.mockResolvedValue({
    accountId: () => "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX",
    sequenceNumber: () => "123456789",
    incrementSequenceNumber: () => {},
  });
});
afterAll(() => {
  if (envBackup === undefined) delete process.env.CONTRACT_ID;
  else process.env.CONTRACT_ID = envBackup;
});

describe("GET /api/jobs/:contractId fundingMode (#1155)", () => {
  it.each(["Upfront", "PerMilestone"] as const)(
    "returns fundingMode=%s",
    async (funding_mode) => {
      mockSimulateTransaction.mockResolvedValue({
        result: { retval: jobScVal([{ amount: 100n, status: "Pending" }], true, { funding_mode }) },
      });

      const res = await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}`).expect(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.fundingMode).toBe(funding_mode);
    },
  );

  it("returns fundingMode null when contract does not report it", async () => {
    mockSimulateTransaction.mockResolvedValue({
      result: { retval: jobScVal([{ amount: 100n, status: "Pending" }], true) },
    });

    const res = await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}`).expect(200);
    expect(res.body.data.fundingMode).toBeNull();
  });
});
