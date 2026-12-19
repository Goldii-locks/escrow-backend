/**
 * #865: GET /api/jobs/tx/:hash with the RPC mocked.
 */
import { jest } from "@jest/globals";
import request from "supertest";
import express from "express";
import { StrKey, xdr } from "@stellar/stellar-sdk";

const mockGetTransaction = jest.fn<(hash: string) => Promise<unknown>>();

jest.unstable_mockModule("@stellar/stellar-sdk/rpc", () => ({
  Server: class MockServer {
    getTransaction = mockGetTransaction;
  },
}));

const { default: router, resetTxStatusCache } = await import("../src/routes/jobs.js");
const { resetJobContractRateLimitBuckets } = await import(
  "../src/middleware/job-contract-rate-limit.js"
);

const HASH = "a".repeat(64);

function buildApp() {
  const app = express();
  app.use("/api/jobs", router);
  return app;
}

/** A real TransactionResult, decoded from base64 as the RPC client does (#1087). */
function resultXdr(code: "txSuccess" | "txFailed"): xdr.TransactionResult {
  const encoded = new xdr.TransactionResult({
    feeCharged: 100n,
    result:
      code === "txSuccess"
        ? xdr.TransactionResultResult.txSuccess([])
        : xdr.TransactionResultResult.txFailed([]),
    ext: xdr.TransactionResultExt.v0(),
  }).toXdr("base64");
  return xdr.TransactionResult.fromXdr(encoded, "base64");
}

const ESCROW_ID = Buffer.alloc(32, 1);
const FACTORY_ID = Buffer.alloc(32, 2);

/** Diagnostic event round-tripped through base64, as the RPC client decodes it. */
function diagnosticEvent(
  data: xdr.ScVal,
  opts: { topics?: xdr.ScVal[]; contractId?: Uint8Array } = {},
): xdr.DiagnosticEvent {
  const { topics = [xdr.ScVal.scvSymbol("error")], contractId = ESCROW_ID } = opts;
  const event = new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: new xdr.ContractId(contractId),
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })),
    }),
  });
  return xdr.DiagnosticEvent.fromXdr(event.toXdr("base64"), "base64");
}

const contractErrorVal = (code: number): xdr.ScVal =>
  xdr.ScVal.scvError(xdr.ScError.sceContract(code));

async function failedTxError(events?: xdr.DiagnosticEvent[]): Promise<string> {
  mockGetTransaction.mockResolvedValue({
    status: "FAILED", ledger: 99, createdAt: 1700000001,
    resultXdr: resultXdr("txFailed"),
    diagnosticEventsXdr: events,
  });
  const res = await request(buildApp()).get(`/api/jobs/tx/${HASH}`).expect(200);
  return res.body.data.error;
}

beforeEach(() => {
  mockGetTransaction.mockReset();
  resetTxStatusCache();
  resetJobContractRateLimitBuckets();
});

describe("GET /api/jobs/tx/:hash (#865)", () => {
  it("rejects a hash that is not 64 hex chars", async () => {
    await request(buildApp()).get("/api/jobs/tx/xyz").expect(400);
    expect(mockGetTransaction).not.toHaveBeenCalled();
  });

  it("returns NOT_FOUND and never caches it", async () => {
    mockGetTransaction.mockResolvedValue({ status: "NOT_FOUND" });
    const res = await request(buildApp()).get(`/api/jobs/tx/${HASH}`).expect(200);
    expect(res.body.data).toEqual({ status: "NOT_FOUND", ledger: null, createdAt: null, resultCode: null });
    await request(buildApp()).get(`/api/jobs/tx/${HASH}`).expect(200);
    expect(mockGetTransaction).toHaveBeenCalledTimes(2);
  });

  it("returns SUCCESS and caches it", async () => {
    mockGetTransaction.mockResolvedValue({
      status: "SUCCESS", ledger: 1234, createdAt: 1700000000, resultXdr: resultXdr("txSuccess"),
    });
    const res = await request(buildApp()).get(`/api/jobs/tx/${HASH}`).expect(200);
    expect(res.body.data).toEqual({
      status: "SUCCESS", ledger: 1234, createdAt: 1700000000, resultCode: "txSuccess",
    });
    await request(buildApp()).get(`/api/jobs/tx/${HASH}`).expect(200);
    expect(mockGetTransaction).toHaveBeenCalledTimes(1);
  });

  it("returns a null resultCode when the RPC sent no result XDR (#1087)", async () => {
    mockGetTransaction.mockResolvedValue({ status: "FAILED", ledger: 99, createdAt: 1700000001 });
    const res = await request(buildApp()).get(`/api/jobs/tx/${HASH}`).expect(200);
    expect(res.body.data).toEqual({
      status: "FAILED", ledger: 99, createdAt: 1700000001, resultCode: null,
      error: "Transaction failed on-chain",
    });
  });

  it("maps a FAILED contract error to the escrow error message", async () => {
    mockGetTransaction.mockResolvedValue({
      status: "FAILED", ledger: 99, createdAt: 1700000001,
      resultXdr: resultXdr("txFailed"),
      diagnosticEventsXdr: [diagnosticEvent(contractErrorVal(3))],
    });
    const res = await request(buildApp()).get(`/api/jobs/tx/${HASH}`).expect(200);
    expect(res.body.data).toEqual({
      status: "FAILED", ledger: 99, createdAt: 1700000001, resultCode: "txFailed",
      error: "Escrow is already funded",
    });
  });
});

describe("FAILED contract error extraction (#1088)", () => {
  afterEach(() => {
    delete process.env.FACTORY_CONTRACT_ID;
  });

  it("finds the error in the event topics", async () => {
    const event = diagnosticEvent(xdr.ScVal.scvString("escalating error"), {
      topics: [xdr.ScVal.scvSymbol("error"), contractErrorVal(13)],
    });
    expect(await failedTxError([event])).toBe("Escrow is currently paused");
  });

  it("finds an error nested in vec and map values, past events without one", async () => {
    const nested = xdr.ScVal.scvVec([
      xdr.ScVal.scvU32(1),
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("err"), val: contractErrorVal(7) }),
      ]),
    ]);
    const events = [diagnosticEvent(xdr.ScVal.scvVoid()), diagnosticEvent(nested)];
    expect(await failedTxError(events)).toBe(
      "Milestone or escrow status does not allow this operation",
    );
  });

  it("uses the factory's messages for errors emitted by the configured factory", async () => {
    process.env.FACTORY_CONTRACT_ID = StrKey.encodeContract(FACTORY_ID);
    const event = diagnosticEvent(contractErrorVal(1004), { contractId: FACTORY_ID });
    expect(await failedTxError([event])).toBe("Token is not allowed by factory policy");
  });

  it("reports the code of an unmapped contract error", async () => {
    expect(await failedTxError([diagnosticEvent(contractErrorVal(9999))])).toBe(
      "Contract execution reverted (error code 9999)",
    );
  });

  it("falls back for host errors", async () => {
    const hostError = xdr.ScVal.scvError(
      xdr.ScError.sceWasmVm(xdr.ScErrorCode.scecInvalidInput),
    );
    expect(await failedTxError([diagnosticEvent(hostError)])).toBe("Transaction failed on-chain");
  });

  it("falls back when there are no diagnostic events", async () => {
    expect(await failedTxError()).toBe("Transaction failed on-chain");
  });

  it("stops searching beyond the depth limit", async () => {
    let value = contractErrorVal(3);
    for (let i = 0; i < 13; i++) value = xdr.ScVal.scvVec([value]);
    expect(await failedTxError([diagnosticEvent(value)])).toBe("Transaction failed on-chain");
  });
});
