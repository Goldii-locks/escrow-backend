import { truncateForLog } from "../src/utils/log-redaction.js";
import { jest } from "@jest/globals";
import request from "supertest";
import express from "express";
import { autoAuth } from "./helpers/api-key-helper.js";
import logger from "../src/utils/logger.js";
import { jobScVal, CLIENT, FREELANCER, ARBITER, TOKEN } from "./helpers/scval-fixtures.js";

/** The info-level form of an address (#683): first and last four characters. */
const masked = (address: string): string => `${address.slice(0, 4)}\u2026${address.slice(-4)}`;

const VALID_CONTRACT =
  "CARZQMYKDGA4TTIE2XBDJ42EX27VYLLJGGG4WGUIXXWIVHPDTX3UCLJA";

const mockGetAccount = jest.fn<() => Promise<unknown>>();
const mockSimulateTransaction = jest.fn<() => Promise<unknown>>();
const mockGetFeeStats = jest.fn<() => Promise<unknown>>();

jest.unstable_mockModule("@stellar/stellar-sdk/rpc", () => ({
  Server: class MockServer {
    getAccount = mockGetAccount;
    simulateTransaction = mockSimulateTransaction;
    getFeeStats = mockGetFeeStats;
  },
}));

const { default: router } = await import("../src/routes/jobs.js");

function buildApp() {
  const app = express();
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

describe("GET /api/jobs/:contractId – response format and status codes", () => {
  const originalApiKey = process.env.API_KEY;

  beforeEach(() => {
    mockGetAccount.mockReset();
    mockSimulateTransaction.mockReset();
    mockGetFeeStats.mockReset();
    mockGetFeeStats.mockResolvedValue({ sorobanInclusionFee: { p90: "5000" } });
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
  });

  it("returns 400 with a standardized error body for invalid contractId", async () => {
    const res = await request(buildApp())
      .get("/api/jobs/not-a-contract")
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

  // Deliberately unauthenticated. This route reads contract state that anyone
  // can simulate against public RPC, so it no longer requires x-api-key. These
  // three replace the previous 401 suite and exist to stop the gate being
  // reintroduced: a browser cannot hold a secret, so the key only ever blocked
  // the dashboard from reading public data.

  it("reaches the contract when API_KEY is configured and the header is missing", async () => {
    process.env.API_KEY = "secret-key";

    await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}`);

    expect(mockGetAccount).not.toHaveBeenCalled();
  });

  it("ignores a wrong API key rather than rejecting it", async () => {
    process.env.API_KEY = "secret-key";

    const res = await request(buildApp())
      .get(`/api/jobs/${VALID_CONTRACT}`)
      .set("x-api-key", "wrong-key");

    expect(res.status).not.toBe(401);
  });

  it("does not fail closed when API_KEY is not set", async () => {
    delete process.env.API_KEY;

    await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}`);

    expect(mockGetAccount).not.toHaveBeenCalled();
  });

  it("returns 404 when simulation reports the job was not found", async () => {
    mockSimulateTransaction.mockResolvedValue({
      error: "contract not found on network",
    });

    const res = await request(buildApp())
      .get(`/api/jobs/${VALID_CONTRACT}`)
      .expect(404);

    expect(res.body).toEqual({ success: false, error: "Job not found" });
  });

  it("returns 404 when simulation succeeds but no job payload is present", async () => {
    mockSimulateTransaction.mockResolvedValue({ result: { retval: null } });

    const res = await request(buildApp())
      .get(`/api/jobs/${VALID_CONTRACT}`)
      .expect(404);

    expect(res.body).toEqual({ success: false, error: "Job not found" });
  });

  it("returns 500 for unexpected simulation failures", async () => {
    mockSimulateTransaction.mockResolvedValue({
      error: "host unreachable",
    });

    const res = await request(buildApp())
      .get(`/api/jobs/${VALID_CONTRACT}`)
      .expect(500);

    expect(res.body).toEqual({ success: false, error: "Internal server error" });
  });

  it("returns 500 when the RPC client throws", async () => {
    mockSimulateTransaction.mockRejectedValue(new Error("upstream failure"));

    const res = await request(buildApp())
      .get(`/api/jobs/${VALID_CONTRACT}`)
      .expect(500);

    expect(res.body).toEqual({ success: false, error: "Internal server error" });
  });

  it("returns 200 with a standardized success envelope for a valid job", async () => {
    const retval = jobScVal([{ amount: 100n, status: "Delivered" }]);

    mockSimulateTransaction.mockResolvedValue({
      result: { retval },
    });

    const res = await request(buildApp())
      .get(`/api/jobs/${VALID_CONTRACT}`)
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual({
      id: VALID_CONTRACT,
      client: CLIENT,
      freelancer: FREELANCER,
      arbiter: ARBITER,
      token: TOKEN,
      funded: true,
      autoReleaseSeconds: null,
      fundingMode: null,
      fundedAt: null,
      acceptedCount: null,
      pausedByAdmin: false,
      pausedByEmergency: false,
      cancelLocked: false,
      milestones: [{
        index: 0, amount: "100", releasedAmount: null, status: "Delivered",
        deliveredAt: null, funded: null, specHash: null, deliverable: null, dueAt: null, extensionSeconds: 0,
      }],
    });
  });

  it("returns pause and cancel-lock flags from get_escrow_state", async () => {
    // get_escrow_state nests the flags under `paused` and `cancel`.
    const retval = jobScVal([{ amount: 100n, status: "Delivered" }], true, {
      escrow_flags: { paused_admin: true, paused_emergency: false, cancel_locked: true },
    });
    mockSimulateTransaction.mockResolvedValueOnce({ result: { retval } });

    const res = await request(buildApp())
      .get(`/api/jobs/${VALID_CONTRACT}`)
      .expect(200);

    expect(mockSimulateTransaction).toHaveBeenCalledTimes(1);
    expect(res.body.data.pausedByAdmin).toBe(true);
    expect(res.body.data.pausedByEmergency).toBe(false);
    expect(res.body.data.cancelLocked).toBe(true);
  });
});

describe("GET /api/jobs/:contractId – logging traces", () => {
  let infoSpy: ReturnType<typeof jest.spyOn>;
  let warnSpy: ReturnType<typeof jest.spyOn>;
  let errorSpy: ReturnType<typeof jest.spyOn>;
  const origApiKey = process.env.API_KEY;

  beforeEach(() => {
    mockGetAccount.mockReset();
    mockSimulateTransaction.mockReset();
    mockGetFeeStats.mockReset();
    mockGetFeeStats.mockResolvedValue({ sorobanInclusionFee: { p90: "5000" } });
    mockGetAccount.mockResolvedValue({
      accountId: () =>
        "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX",
      sequenceNumber: () => "123456789",
      incrementSequenceNumber: () => {},
    });
    infoSpy = jest.spyOn(logger, "debug");
    warnSpy = jest.spyOn(logger, "warn");
    errorSpy = jest.spyOn(logger, "error");
  });

  afterEach(() => {
    infoSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  afterAll(() => {
    if (origApiKey === undefined) {
      delete process.env.API_KEY;
    } else {
      process.env.API_KEY = origApiKey;
    }
  });

  it("logs 'Fetching job' on entry with the contractId", async () => {
    await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}`);
    expect(infoSpy).toHaveBeenCalledWith("Fetching job", { contractId: VALID_CONTRACT });
  });

  it("logs 'Invalid contractId provided' for bad contract IDs", async () => {
    await request(buildApp()).get("/api/jobs/not-a-contract");
    expect(warnSpy).toHaveBeenCalledWith("Invalid contractId provided", {
      contractId: truncateForLog("not-a-contract"),
    });
  });

  it("does not reject the request when API_KEY is set but not supplied", async () => {
    // This route is deliberately unauthenticated: it reads contract state
    // anyone can simulate against public RPC. The gate used to log
    // "Unauthorized request" here and return 401.
    process.env.API_KEY = "secret-key";
    await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}`);
    expect(warnSpy).not.toHaveBeenCalledWith("Unauthorized request", {
      contractId: VALID_CONTRACT,
    });
  });

  it("logs 'Job not found' when simulation reports not found", async () => {
    mockSimulateTransaction.mockResolvedValue({ error: "contract not found on network" });
    await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}`);
    expect(warnSpy).toHaveBeenCalledWith("Job not found", { contractId: VALID_CONTRACT });
  });

  it("logs 'Failed to fetch job' on unexpected simulation error", async () => {
    mockSimulateTransaction.mockResolvedValue({ error: "host unreachable" });
    await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}`);
    expect(errorSpy).toHaveBeenCalledWith("Failed to fetch job", {
      contractId: VALID_CONTRACT,
      method: "get_escrow_state",
      status: 500,
      error: "host unreachable",
    });
  });

  it("logs 'Failed to fetch job' when the RPC client throws", async () => {
    mockSimulateTransaction.mockRejectedValue(new Error("upstream failure"));
    await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}`);
    expect(errorSpy).toHaveBeenCalledWith("Failed to fetch job", {
      contractId: VALID_CONTRACT,
      error: "upstream failure",
    });
  });

  it("logs 'Job fetched successfully' on success with job data", async () => {
    mockSimulateTransaction.mockResolvedValue({
      result: {
        retval: jobScVal(),
      },
    });

    await request(buildApp()).get(`/api/jobs/${VALID_CONTRACT}`);

    expect(infoSpy).toHaveBeenCalledWith("Job fetched successfully", {
      contractId: VALID_CONTRACT,
      // Info logs mask addresses of 10+ characters (#683).
      client: masked(CLIENT),
      freelancer: masked(FREELANCER),
      arbiter: masked(ARBITER),
      token: masked(TOKEN),
      funded: true,
      milestoneCount: 1,
    });
  });

  it("with feeStats enabled, GET /:contractId makes no getFeeStats call (#883)", async () => {
    const origStrategy = process.env.INCLUSION_FEE_STRATEGY;
    process.env.INCLUSION_FEE_STRATEGY = "feeStats";
    mockSimulateTransaction.mockResolvedValue({
      result: {
        retval: jobScVal(),
      },
    });

    try {
      const res = await request(buildApp())
        .get(`/api/jobs/${VALID_CONTRACT}`)
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(mockGetFeeStats).not.toHaveBeenCalled();
    } finally {
      if (origStrategy === undefined) {
        delete process.env.INCLUSION_FEE_STRATEGY;
      } else {
        process.env.INCLUSION_FEE_STRATEGY = origStrategy;
      }
    }
  });
});
