import { jest } from "@jest/globals";
import request from "supertest";
import express from "express";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { autoAuth } from "./helpers/api-key-helper.js";
import { jobScVal, CLIENT, FREELANCER, ARBITER } from "./helpers/scval-fixtures.js";
import { initSchema, setDb } from "../src/indexer/db.js";

const VALID_CONTRACT = "CARZQMYKDGA4TTIE2XBDJ42EX27VYLLJGGG4WGUIXXWIVHPDTX3UCLJA";
const STRANGER = "GBXGQJWVLWOYHFLVTKWV5FGHA3LNYY2JQKM7OAJAUEQFU6LPCSEFVXON";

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
  app.use(express.json({ limit: "64kb" }));
  app.use(autoAuth);
  app.use("/api/jobs", router);
  return app;
}

const knownContractEnvBackup = process.env.CONTRACT_ID;
let testDb: Database.Database;

beforeAll(() => {
  testDb = new Database(":memory:");
  setDb(testDb);
  initSchema();
});

beforeEach(() => {
  process.env.CONTRACT_ID = VALID_CONTRACT;
  mockGetAccount.mockReset();
  mockSimulateTransaction.mockReset();
  mockGetFeeStats.mockReset();
  mockGetFeeStats.mockResolvedValue({ sorobanInclusionFee: { p90: "5000" } });
  mockGetAccount.mockResolvedValue({
    accountId: () => "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX",
    sequenceNumber: () => "123456789",
    incrementSequenceNumber: () => {},
  });
  // First call: get_job, second (if any): get_escrow_state
  const retval = jobScVal([{ amount: 100n, status: "Delivered" }]);
  mockSimulateTransaction.mockResolvedValue({ result: { retval } });
  testDb.exec("CREATE TABLE IF NOT EXISTS deliverables (contract_id TEXT NOT NULL, milestone_index INTEGER NOT NULL, hash TEXT NOT NULL, link TEXT, note TEXT, file_base64 TEXT, file_type TEXT, file_name TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (contract_id, milestone_index, hash))");
  testDb.exec("DELETE FROM deliverables");
});

afterAll(() => {
  if (knownContractEnvBackup === undefined) delete process.env.CONTRACT_ID;
  else process.env.CONTRACT_ID = knownContractEnvBackup;
  testDb.close();
});

function hashFor(link: string | null, note: string | null): string {
  return createHash("sha256").update(`${link ?? ""}\n${note ?? ""}`, "utf8").digest("hex");
}

describe("deliverable storage (#1152)", () => {
  it("stores a deliverable and returns it to a job party but not a stranger", async () => {
    const app = buildApp();
    const body = {
      milestone_index: 0,
      hash: hashFor("https://example.com/work", "done"),
      link: "https://example.com/work",
      note: "done",
      fileType: "text/plain",
      fileName: "note.txt",
    };

    const post = await request(app)
      .post(`/api/jobs/${VALID_CONTRACT}/deliverable`)
      .send(body)
      .expect(201);

    expect(post.body.success).toBe(true);
    expect(post.body.data.hash).toBe(body.hash);

    const asParty = await request(app)
      .get(`/api/jobs/${VALID_CONTRACT}/deliverable/0`)
      .query({ address: FREELANCER })
      .expect(200);
    expect(asParty.body.data.link).toBe(body.link);
    expect(asParty.body.data.note).toBe(body.note);

    await request(app)
      .get(`/api/jobs/${VALID_CONTRACT}/deliverable/0`)
      .query({ address: STRANGER })
      .expect(403);
  });

  it("rejects oversized and wrongly typed uploads before writing", async () => {
    const app = buildApp();
    const oversized = {
      milestone_index: 0,
      hash: "a".repeat(64),
      fileBase64: "A".repeat(6 * 1024 * 1024),
      fileType: "application/pdf",
      fileName: "big.pdf",
    };

    const tooBig = await request(app)
      .post(`/api/jobs/${VALID_CONTRACT}/deliverable`)
      .send(oversized);
    expect([400, 413]).toContain(tooBig.status);

    const wrongType = await request(app)
      .post(`/api/jobs/${VALID_CONTRACT}/deliverable`)
      .send({
        milestone_index: 0,
        hash: hashFor("https://example.com/x", null),
        link: "https://example.com/x",
        fileType: "application/x-msdownload",
      })
      .expect(415);

    expect(wrongType.body.error).toBe("Unsupported deliverable file type");

    const count = testDb.prepare("SELECT COUNT(*) AS n FROM deliverables").get() as { n: number };
    expect(count.n).toBe(0);
  });
});
