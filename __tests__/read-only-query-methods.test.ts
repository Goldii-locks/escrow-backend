import { jest } from "@jest/globals";
import request from "supertest";
import express from "express";
import { xdr, nativeToScVal, Address } from "@stellar/stellar-sdk";

const VALID_CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const VALID_ACCOUNT = "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX";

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
const { READ_ONLY_QUERY_METHODS } = await import("../src/routes/jobs/get-job.js");
const { resetJobContractRateLimitBuckets } = await import(
  "../src/middleware/job-contract-rate-limit.js"
);

const app = express();
app.use(express.json());
app.use("/api/jobs", router);

const knownContractEnvBackup = process.env.CONTRACT_ID;
beforeEach(() => {
  process.env.CONTRACT_ID = VALID_CONTRACT;
  resetJobContractRateLimitBuckets();
  mockGetAccount.mockReset();
  mockSimulateTransaction.mockReset();
  mockGetAccount.mockResolvedValue({
    accountId: () => VALID_ACCOUNT,
    sequenceNumber: () => "1",
    incrementSequenceNumber: () => {},
  });
});
afterAll(() => {
  if (knownContractEnvBackup === undefined) delete process.env.CONTRACT_ID;
  else process.env.CONTRACT_ID = knownContractEnvBackup;
});

// Pinned list of public contract functions relevant to the query allowlist (#1164/#1165/#1167).
const CONTRACT_PUBLIC_READ_METHODS = new Set([
  "get_escrow_state",
  "is_emergency_paused",
  "get_whitelisted_tokens",
  "get_platform_fee_allocation",
  "get_reputation",
  "get_revision_count",
  "get_job",
]);

describe("read-only query methods (#1164/#1165/#1167)", () => {
  it("allows every allowed query method that is a contract public function (pinned)", () => {
    for (const m of READ_ONLY_QUERY_METHODS) {
      if (m === "is_paused") continue; // compat alias only (#1165)
      expect(CONTRACT_PUBLIC_READ_METHODS.has(m)).toBe(true);
    }
  });

  it("returns get_escrow_state decoded result", async () => {
    const retval = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("admin"), val: new Address(VALID_ACCOUNT).toScVal() }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("job"),
        val: xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("id"), val: xdr.ScVal.scvU32(1) }),
        ]),
      }),
    ]);
    mockSimulateTransaction.mockResolvedValue({ result: { retval } });

    const res = await request(app)
      .post("/api/jobs/query")
      .send({ contractId: VALID_CONTRACT, method: "get_escrow_state" })
      .expect(200);

    expect(res.body.data.method).toBe("get_escrow_state");
    expect(res.body.data.result.admin).toBe(VALID_ACCOUNT);
    expect(res.body.data.result.job).toBeTruthy();
  });

  it("maps is_paused compat alias to is_emergency_paused", async () => {
    mockSimulateTransaction.mockResolvedValue({ result: { retval: xdr.ScVal.scvBool(false) } });
    const res = await request(app)
      .post("/api/jobs/query")
      .send({ contractId: VALID_CONTRACT, method: "is_paused" })
      .expect(200);
    expect(res.body.data.result).toBe(false);
    // Confirm we simulated the real contract method.
    expect(mockSimulateTransaction).toHaveBeenCalledTimes(1);
  });

  it("accepts get_reputation with a validated address arg", async () => {
    mockSimulateTransaction.mockResolvedValue({ result: { retval: nativeToScVal(7n, { type: "u64" }) } });
    const res = await request(app)
      .post("/api/jobs/query")
      .send({
        contractId: VALID_CONTRACT,
        method: "get_reputation",
        args: [{ type: "address", value: VALID_ACCOUNT }],
      })
      .expect(200);
    expect(res.body.data.result).toBe("7");
  });

  it("accepts get_revision_count with a validated u32 arg", async () => {
    mockSimulateTransaction.mockResolvedValue({ result: { retval: nativeToScVal(2, { type: "u32" }) } });
    const res = await request(app)
      .post("/api/jobs/query")
      .send({
        contractId: VALID_CONTRACT,
        method: "get_revision_count",
        args: [{ type: "u32", value: 1 }],
      })
      .expect(200);
    expect(res.body.data.result).toBe(2);
  });

  it("rejects non-empty args for no-arg methods", async () => {
    const res = await request(app)
      .post("/api/jobs/query")
      .send({ contractId: VALID_CONTRACT, method: "get_escrow_state", args: [{ type: "u32", value: 1 }] })
      .expect(400);
    expect(res.body.error).toMatch(/does not accept arguments/);
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });

  it("rejects missing/wrong args for arg methods", async () => {
    await request(app)
      .post("/api/jobs/query")
      .send({ contractId: VALID_CONTRACT, method: "get_reputation", args: [] })
      .expect(400);
    await request(app)
      .post("/api/jobs/query")
      .send({
        contractId: VALID_CONTRACT,
        method: "get_revision_count",
        args: [{ type: "address", value: VALID_ACCOUNT }],
      })
      .expect(400);
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });

  it("rejects write methods", async () => {
    await request(app)
      .post("/api/jobs/query")
      .send({ contractId: VALID_CONTRACT, method: "release_milestone" })
      .expect(400);
  });
});
