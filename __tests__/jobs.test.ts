import { jest } from "@jest/globals";
import request from "supertest";
import express from "express";
import { autoAuth } from "./helpers/api-key-helper.js";
import type { NextFunction, Request, Response } from "express";
import { xdr } from "@stellar/stellar-sdk";
import { jobScVal, CLIENT, FREELANCER, ARBITER, TOKEN } from "./helpers/scval-fixtures.js";

const VALID_CONTRACT =
  "CARZQMYKDGA4TTIE2XBDJ42EX27VYLLJGGG4WGUIXXWIVHPDTX3UCLJA";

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
  app.use(autoAuth);
  app.use("/api/jobs", router);
  // Add error interceptor for test coverage
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const _message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ success: false, error: "Internal server error" });
  });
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

describe("GET /api/jobs/:contractId – error interceptor", () => {
  beforeEach(() => {
    mockGetAccount.mockReset();
    mockSimulateTransaction.mockReset();
    mockGetAccount.mockResolvedValue({
      accountId: () =>
        "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX",
      sequenceNumber: () => "123456789",
      incrementSequenceNumber: () => {},
    });
  });

  it("returns sanitized 500 for unexpected simulation errors (no leak)", async () => {
    mockSimulateTransaction.mockResolvedValue({
      error: "host unreachable - internal detail",
    });

    const res = await request(buildApp())
      .get(`/api/jobs/${VALID_CONTRACT}`)
      .expect(500);

    expect(res.body).toEqual({ success: false, error: "Internal server error" });
    expect(res.text).not.toContain("host unreachable");
    expect(res.text).not.toContain("stack");
    expect(res.text).not.toContain("Error");
  });

  it("returns sanitized 500 when RPC client throws (no leak)", async () => {
    mockGetAccount.mockRejectedValue(new Error("connection refused - detail"));

    const res = await request(buildApp())
      .get(`/api/jobs/${VALID_CONTRACT}`)
      .expect(500);

    expect(res.body).toEqual({ success: false, error: "Internal server error" });
    expect(res.text).not.toContain("connection refused");
    expect(res.text).not.toContain("stack");
  });

  it("never includes stack traces in 500 responses", async () => {
    const stackError = new Error("boom");
    stackError.stack = "Error: boom\n    at Object.<anonymous> (/app/src/file.ts:1:1)";
    mockGetAccount.mockRejectedValue(stackError);

    const res = await request(buildApp())
      .get(`/api/jobs/${VALID_CONTRACT}`)
      .expect(500);

    expect(res.body).toEqual({ success: false, error: "Internal server error" });
    expect(res.text).not.toContain("/app/src");
    expect(res.text).not.toContain("file.ts");
    expect(res.text).not.toContain("at ");
  });

  it("returns sanitized 500 for 401-pattern errors in catch (no false mapping)", async () => {
    mockGetAccount.mockRejectedValue(new Error("authentication failed"));

    const res = await request(buildApp())
      .get(`/api/jobs/${VALID_CONTRACT}`)
      .expect(500);

    expect(res.body).toEqual({ success: false, error: "Internal server error" });
  });

  it("returns sanitized 500 when simulation returns a generic error", async () => {
    mockSimulateTransaction.mockResolvedValue({
      error: "some random simulation failure",
    });

    const res = await request(buildApp())
      .get(`/api/jobs/${VALID_CONTRACT}`)
      .expect(500);

    expect(res.body).toEqual({ success: false, error: "Internal server error" });
  });
});

describe("GET /api/jobs/:contractId – real ScVal decoding (#597)", () => {
  beforeEach(() => {
    mockGetAccount.mockReset();
    mockSimulateTransaction.mockReset();
    mockGetAccount.mockResolvedValue({
      accountId: () => "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX",
      sequenceNumber: () => "123456789",
      incrementSequenceNumber: () => {},
    });
  });

  it("decodes an scvMap retval into the job payload", async () => {
    const big = 2n ** 100n + 7n; // well above Number.MAX_SAFE_INTEGER
    mockSimulateTransaction.mockResolvedValue({
      result: {
        retval: jobScVal([
          { amount: 500n, status: "Pending" },
          { amount: big, status: "Released" },
        ]),
      },
    });

    const res = await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}`).expect(200);

    expect(res.body.data).toEqual({
      id: VALID_CONTRACT,
      client: CLIENT,
      freelancer: FREELANCER,
      arbiter: ARBITER,
      token: TOKEN,
      funded: true,
      autoReleaseSeconds: null,
      fundingMode: null,
      pausedByAdmin: false,
      pausedByEmergency: false,
      cancelLocked: false,
      fundedAt: null,
      acceptedCount: null,
      milestones: [
        { index: 0, amount: "500", status: "Pending" },
        { index: 1, amount: big.toString(), status: "Released" },
      ].map((m) => ({
        ...m, releasedAmount: null, deliveredAt: null, funded: null, specHash: null, deliverable: null, dueAt: null, extensionSeconds: 0,
      })),
    });
  });

  it("returns 500 for a retval that is not a job struct", async () => {
    mockSimulateTransaction.mockResolvedValue({ result: { retval: xdr.ScVal.scvU32(1) } });

    await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}`).expect(500);
  });
});
