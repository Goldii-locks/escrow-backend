// __tests__/known-contract-gate.test.ts
//
// Known-contract gate (#1091): a syntactically valid contract id is not
// enough to reach the RPC. A request for a contract this deployment does
// not serve must 404 before any getAccount/prepareTransaction/simulation
// call, while configured, indexed and factory-registered contracts keep
// working.
import { jest } from "@jest/globals";
import request from "supertest";
import express from "express";
import Database from "better-sqlite3";
import { StrKey } from "@stellar/stellar-sdk";
import { initSchema, insertEvent, setDb } from "../src/indexer/db.js";
import { resetKnownContractCache } from "../src/middleware/known-contract.js";
import { TEST_API_KEY } from "./helpers/api-key-helper.js";

const mockGetAccount = jest.fn<() => Promise<unknown>>();
const mockPrepareTransaction = jest.fn<() => Promise<unknown>>();

jest.unstable_mockModule("@stellar/stellar-sdk/rpc", () => ({
  Server: class MockServer {
    getAccount = mockGetAccount;
    prepareTransaction = mockPrepareTransaction;
  },
}));

const { default: router } = await import("../src/routes/jobs.js");

const SOURCE_ADDRESS = "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX";
const CONFIGURED = "CARZQMYKDGA4TTIE2XBDJ42EX27VYLLJGGG4WGUIXXWIVHPDTX3UCLJA";
const INDEXED = StrKey.encodeContract(Buffer.alloc(32, 11));
const FACTORY_DB = StrKey.encodeContract(Buffer.alloc(32, 12));
const FACTORY_ENV = StrKey.encodeContract(Buffer.alloc(32, 13));
const UNKNOWN = StrKey.encodeContract(Buffer.alloc(32, 14));

function validBody(contractId: string) {
  return { contractId, method: "fund", args: [], sourceAddress: SOURCE_ADDRESS };
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/jobs", router);
  return app;
}

let testDb: Database.Database;
const originalEnv = {
  contractId: process.env.CONTRACT_ID,
  factoryId: process.env.FACTORY_CONTRACT_ID,
};

beforeAll(() => {
  testDb = new Database(":memory:");
  setDb(testDb);
  initSchema();
});

afterAll(() => {
  if (originalEnv.contractId === undefined) delete process.env.CONTRACT_ID;
  else process.env.CONTRACT_ID = originalEnv.contractId;
  if (originalEnv.factoryId === undefined) delete process.env.FACTORY_CONTRACT_ID;
  else process.env.FACTORY_CONTRACT_ID = originalEnv.factoryId;
  testDb.close();
});

beforeEach(() => {
  resetKnownContractCache();
  delete process.env.CONTRACT_ID;
  delete process.env.FACTORY_CONTRACT_ID;
  testDb.exec("DELETE FROM events; DELETE FROM monitored_contracts");
  mockGetAccount.mockReset();
  mockPrepareTransaction.mockReset();
  mockGetAccount.mockResolvedValue({
    accountId: () => SOURCE_ADDRESS,
    sequenceNumber: () => "1",
    incrementSequenceNumber: () => {},
  });
  mockPrepareTransaction.mockResolvedValue({
    toXDR: () => "AAAAAQ==",
    hash: () => Buffer.from("aa".repeat(32), "hex"),
    fee: "100",
  });
});

describe("known-contract gate (#1091)", () => {
  it("answers 404 for an unknown contract before any RPC call on build-tx", async () => {
    const res = await request(buildApp())
      .post("/api/jobs/build-tx")
      .set("x-api-key", TEST_API_KEY)
      .send(validBody(UNKNOWN))
      .expect(404);

    expect(res.body).toEqual({ success: false, error: "Contract not found" });
    expect(mockGetAccount).not.toHaveBeenCalled();
    expect(mockPrepareTransaction).not.toHaveBeenCalled();
  });

  it("answers 404 for an unknown contract on other :contractId routes before any RPC", async () => {
    const app = buildApp();

    await request(app)
      .get(`/api/jobs/${UNKNOWN}`)
      .set("x-api-key", TEST_API_KEY)
      .expect(404);
    await request(app)
      .get(`/api/jobs/${UNKNOWN}/whitelist`)
      .set("x-api-key", TEST_API_KEY)
      .expect(404);
    await request(app)
      .get(`/api/jobs/${UNKNOWN}/history`)
      .set("x-api-key", TEST_API_KEY)
      .expect(404);

    expect(mockGetAccount).not.toHaveBeenCalled();
    expect(mockPrepareTransaction).not.toHaveBeenCalled();
  });

  it("serves the configured CONTRACT_ID", async () => {
    process.env.CONTRACT_ID = CONFIGURED;

    await request(buildApp())
      .post("/api/jobs/build-tx")
      .set("x-api-key", TEST_API_KEY)
      .send(validBody(CONFIGURED))
      .expect(200);

    expect(mockGetAccount).toHaveBeenCalledTimes(1);
  });

  it("serves a contract indexed in the events table", async () => {
    insertEvent(INDEXED, "initialized", 100, 1000, JSON.stringify({ client: "GCLIENT" }));

    await request(buildApp())
      .post("/api/jobs/build-tx")
      .set("x-api-key", TEST_API_KEY)
      .send(validBody(INDEXED))
      .expect(200);
  });

  it("serves a contract registered in the factory registry (monitored_contracts)", async () => {
    testDb
      .prepare("INSERT INTO monitored_contracts (contract_id, label) VALUES (?, ?)")
      .run(FACTORY_DB, "escrow child");

    await request(buildApp())
      .post("/api/jobs/build-tx")
      .set("x-api-key", TEST_API_KEY)
      .send(validBody(FACTORY_DB))
      .expect(200);
  });

  it("serves the configured FACTORY_CONTRACT_ID", async () => {
    process.env.FACTORY_CONTRACT_ID = FACTORY_ENV;

    await request(buildApp())
      .post("/api/jobs/build-tx")
      .set("x-api-key", TEST_API_KEY)
      .send(validBody(FACTORY_ENV))
      .expect(200);
  });

  it("does not cache the 404, so a contract indexed a moment later works at once", async () => {
    const app = buildApp();
    await request(app)
      .post("/api/jobs/build-tx")
      .set("x-api-key", TEST_API_KEY)
      .send(validBody(UNKNOWN))
      .expect(404);

    insertEvent(UNKNOWN, "initialized", 100, 1000, JSON.stringify({ client: "GCLIENT" }));

    await request(app)
      .post("/api/jobs/build-tx")
      .set("x-api-key", TEST_API_KEY)
      .send(validBody(UNKNOWN))
      .expect(200);
  });
});
