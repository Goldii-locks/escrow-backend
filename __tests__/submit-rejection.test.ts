/**
 * POST /api/jobs/submit with the real Stellar SDK and a mocked RPC server:
 * undecodable envelopes (#1089) and network rejections (#1090).
 */
import { jest } from "@jest/globals";
import request from "supertest";
import express from "express";
import { createHash } from "crypto";
import {
  Account,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

const mockSendTransaction = jest.fn<(tx: unknown) => Promise<unknown>>();
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

jest.unstable_mockModule("@stellar/stellar-sdk/rpc", () => ({
  Server: class MockServer {
    sendTransaction = mockSendTransaction;
  },
}));
jest.unstable_mockModule("../src/utils/logger.js", () => ({ default: mockLogger }));

const { default: router, resetSubmitCache, submitCache } = await import("../src/routes/jobs.js");
const { resetSubmitRateLimitBuckets } = await import(
  "../src/middleware/job-contract-rate-limit.js"
);

const app = express();
app.use(express.json());
app.use("/api/jobs", router);

const submit = (signedXdr: string) => request(app).post("/api/jobs/submit").send({ signedXdr });

const keypair = Keypair.random();
const signedTx = new TransactionBuilder(new Account(keypair.publicKey(), "1"), {
  fee: BASE_FEE,
  networkPassphrase: Networks.TESTNET,
})
  .addOperation(Operation.bumpSequence({ bumpTo: "5" }))
  .setTimeout(0)
  .build();
signedTx.sign(keypair);
const SIGNED_XDR = signedTx.toEnvelope().toXdr("base64");

/** `sendTransaction` response for a rejected tx, decoded as the SDK does. */
function rejection(result: xdr.TransactionResultResult, feeCharged = 100n) {
  const encoded = new xdr.TransactionResult({
    feeCharged,
    result,
    ext: xdr.TransactionResultExt.v0(),
  }).toXdr("base64");
  return {
    status: "ERROR",
    hash: "a".repeat(64),
    errorResult: xdr.TransactionResult.fromXdr(encoded, "base64"),
  };
}

beforeEach(() => {
  mockSendTransaction.mockReset();
  for (const fn of Object.values(mockLogger)) fn.mockClear();
  resetSubmitCache();
  resetSubmitRateLimitBuckets();
});

describe("undecodable signedXdr (#1089)", () => {
  it.each([
    ["too short for an envelope", "AAAA"],
    ["not an envelope", Buffer.alloc(64, 0xff).toString("base64")],
  ])("returns 400 and only warns when the XDR is %s", async (_name, signedXdr) => {
    const res = await submit(signedXdr).expect(400);

    expect(res.body).toEqual({ success: false, error: "Malformed transaction XDR" });
    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).toHaveBeenCalledWith("Malformed transaction XDR", {
      traceId: expect.any(String),
      xdrLength: signedXdr.length,
      xdrSha256Prefix: createHash("sha256").update(signedXdr).digest("hex").slice(0, 12),
    });
    expect(mockSendTransaction).not.toHaveBeenCalled();
    expect(submitCache.getStats()).toMatchObject({ hits: 0, misses: 0 });
  });

  it("submits a decodable transaction", async () => {
    mockSendTransaction.mockResolvedValue({ status: "PENDING", hash: "abc" });

    const res = await submit(SIGNED_XDR).expect(200);

    expect(res.body).toEqual({ success: true, data: { status: "PENDING", hash: "abc" } });
    expect(mockSendTransaction).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).not.toHaveBeenCalled();
    expect(mockLogger.error).not.toHaveBeenCalled();
  });
});

describe("network rejections (#1090)", () => {
  it.each<[string, xdr.TransactionResultResult]>([
    ["tx_bad_seq", xdr.TransactionResultResult.txBadSeq()],
    ["tx_insufficient_balance", xdr.TransactionResultResult.txInsufficientBalance()],
    // No specific mapping: these used to say "Internal server error".
    ["tx_insufficient_fee", xdr.TransactionResultResult.txInsufficientFee()],
    ["tx_soroban_invalid", xdr.TransactionResultResult.txSorobanInvalid()],
    ["tx_internal_error", xdr.TransactionResultResult.txInternalError()],
  ])("returns 422 with errorCode %s", async (errorCode, result) => {
    mockSendTransaction.mockResolvedValue(rejection(result));

    const res = await submit(SIGNED_XDR).expect(422);

    expect(res.body).toEqual({
      success: false,
      error: "Transaction rejected by network",
      errorCode,
    });
  });

  it.each([
    ["no errorResult", { status: "ERROR", hash: "404".repeat(21) }],
    ["an unrecognised errorResult string", { status: "ERROR", errorResult: "something else" }],
    ["an errorResult without a result code", { status: "ERROR", errorResult: {} }],
  ])("returns 422 without errorCode for %s", async (_name, response) => {
    mockSendTransaction.mockResolvedValue(response);

    const res = await submit(SIGNED_XDR).expect(422);

    expect(res.body).toEqual({ success: false, error: "Transaction rejected by network" });
  });

  it("keeps specific mappings and adds the errorCode to them", async () => {
    mockSendTransaction.mockResolvedValue(rejection(xdr.TransactionResultResult.txBadAuth()));

    const res = await submit(SIGNED_XDR).expect(401);

    expect(res.body).toEqual({
      success: false,
      error: "Unauthorized: invalid signature or wrong network",
      errorCode: "tx_bad_auth",
    });
  });

  it("does not read an HTTP status out of the fee charged", async () => {
    mockSendTransaction.mockResolvedValue(
      rejection(xdr.TransactionResultResult.txBadSeq(), 40100n),
    );
    await submit(SIGNED_XDR).expect(422);
  });

  it("does not cache a rejection", async () => {
    mockSendTransaction
      .mockResolvedValueOnce(rejection(xdr.TransactionResultResult.txBadSeq()))
      .mockResolvedValueOnce({ status: "PENDING", hash: "abc" });

    await submit(SIGNED_XDR).expect(422);
    await submit(SIGNED_XDR).expect(200);
  });
});
