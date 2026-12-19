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

describe("GET /api/jobs/:contractId refund eligibility fields (#1157)", () => {
  it("returns fundedAt (ms), acceptedCount and per-milestone dueAt", async () => {
    const fundedAtSec = BigInt(Math.floor(Date.now() / 1000) - 8 * 24 * 60 * 60); // 8 days ago
    const dueAtSec = BigInt(Math.floor(Date.now() / 1000) - 24 * 60 * 60); // 1 day ago

    mockSimulateTransaction.mockResolvedValue({
      result: {
        retval: jobScVal([{ amount: 100n, status: "Pending" }], true, {
          funding_mode: "Upfront",
          funded_at: fundedAtSec,
          accepted_count: 0,
          milestones_extra: [{ due_at: dueAtSec, funded: true }],
        }),
      },
    });

    const res = await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}`).expect(200);
    const job = res.body.data;

    expect(job.fundedAt).toBe(Number(fundedAtSec) * 1000);
    expect(job.acceptedCount).toBe(0);
    expect(job.milestones[0].dueAt).toBe(Number(dueAtSec));

    // Mirror the frontend eligibility logic described in #1157:
    // withdraw_unaccepted: missing fundedAt means "window not passed"
    const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
    const withdrawEligible = typeof job.fundedAt === "number" && Date.now() - job.fundedAt >= WINDOW_MS;
    expect(withdrawEligible).toBe(true);

    // reclaim_overdue: requires a dueAt; without it reclaimAt is null
    const nowSec = Math.floor(Date.now() / 1000);
    const reclaimEligible = typeof job.milestones[0].dueAt === "number" && job.milestones[0].dueAt <= nowSec;
    expect(reclaimEligible).toBe(true);
  });

  it("returns nulls when contract does not report the fields", async () => {
    mockSimulateTransaction.mockResolvedValue({
      result: { retval: jobScVal([{ amount: 100n, status: "Pending" }], true) },
    });
    const res = await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}`).expect(200);
    expect(res.body.data.fundedAt).toBeNull();
    expect(res.body.data.acceptedCount).toBeNull();
    expect(res.body.data.milestones[0].dueAt).toBeNull();
  });
});
