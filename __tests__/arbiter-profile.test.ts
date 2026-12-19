import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { closeDb, initSchema, insertEvent, setDb } from "../src/indexer/db.js";
import arbiterProfileRoutes from "../src/routes/arbiter-profile.js";
import { resetByWalletRateLimitBuckets } from "../src/middleware/rateLimiter.js";

const CLIENT = "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX";
const FREELANCER = "GB5CRPXUGXZCG6BESL4CM4F3VUAGQGFNYNBHPBRJAGLXXSRYJSEGZHUV";
const ARBITER = "GABNCQRZNTG6MMITD33VHFITKJZ5PSYW2XVEXMP52BSMTPLU7WORDQNT";
const UNKNOWN_ARBITER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

const C1 = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const C2 = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const C3 = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const C4 = "CDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD";

let testDb: Database.Database;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/arbiters", arbiterProfileRoutes);
  return app;
}

beforeAll(() => {
  testDb = new Database(":memory:");
  setDb(testDb);
  initSchema();
});

afterAll(() => {
  closeDb();
});

beforeEach(() => {
  resetByWalletRateLimitBuckets();
  testDb.exec("DELETE FROM events");
  testDb.exec("DELETE FROM job_participants");
});

describe("GET /api/arbiters/:address (#1176)", () => {
  it("returns summary counts, derived outcomes, resolutionSeconds, evidenceCount, and escalated without party addresses", async () => {
    // 1) C1 milestone 0 -> released (paid_amount === amount), 1 evidence, not escalated
    insertEvent(C1, "init", 10, 1765500000, JSON.stringify({ client: CLIENT, freelancer: FREELANCER, arbiter: ARBITER }));
    insertEvent(C1, "dispute", 11, 1765501000, JSON.stringify({ milestone_index: 0 }));
    insertEvent(C1, "evidence", 12, 1765502000, JSON.stringify({ milestone_index: 0, submitter: CLIENT }));
    insertEvent(
      C1,
      "resolve",
      13,
      1765511000,
      JSON.stringify({ milestone_index: 0, arbiter: ARBITER, amount: "1000", paid_amount: "1000" }),
    );

    // 2) C2 milestone 1 -> refunded (paid_amount === 0), 0 evidence, escalated
    insertEvent(C2, "init", 20, 1765550000, JSON.stringify({ client: CLIENT, freelancer: FREELANCER, arbiter: ARBITER }));
    insertEvent(C2, "dispute", 21, 1765551000, JSON.stringify({ milestone_index: 1 }));
    insertEvent(C2, "dispescal", 22, 1765555000, JSON.stringify({ milestone_index: 1 }));
    insertEvent(
      C2,
      "resolve",
      23,
      1765571000,
      JSON.stringify({ milestone_index: 1, arbiter: ARBITER, amount: "500", paid_amount: "0" }),
    );

    // 3) C3 milestone 0 -> split via arbsplit, 2 evidence items
    insertEvent(C3, "init", 30, 1765590000, JSON.stringify({ client: CLIENT, freelancer: FREELANCER, arbiter: ARBITER }));
    insertEvent(C3, "dispute", 31, 1765600000, JSON.stringify({ milestone_index: 0 }));
    insertEvent(C3, "evidence", 32, 1765610000, JSON.stringify({ milestone_index: 0, submitter: CLIENT }));
    insertEvent(C3, "evidence", 33, 1765620000, JSON.stringify({ milestone_index: 0, submitter: FREELANCER }));
    insertEvent(
      C3,
      "arbsplit",
      34,
      1765700000,
      JSON.stringify({ milestone_index: 0, arbiter: ARBITER, amount: "1000", paid_amount: "600" }),
    );

    // 4) C4 milestone 2 -> still open (resolutionSeconds = null, outcome = null)
    insertEvent(C4, "init", 40, 1765750000, JSON.stringify({ client: CLIENT, freelancer: FREELANCER, arbiter: ARBITER }));
    insertEvent(C4, "dispute", 41, 1765760000, JSON.stringify({ milestone_index: 2 }));

    const app = buildApp();
    const res = await request(app).get(`/api/arbiters/${ARBITER}`).expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.data.address).toBe(ARBITER);
    expect(res.body.data.nextCursor).toBeNull();
    expect(res.body.data.summary).toEqual({
      disputes: 4,
      open: 1,
      released: 1,
      refunded: 1,
      split: 1,
      escalated: 1,
    });

    // Ordered newest first: C4, C3, C2, C1
    expect(res.body.data.disputes).toEqual([
      {
        contractId: C4,
        milestoneIndex: 2,
        raisedAt: 1765760000,
        resolvedAt: null,
        resolutionSeconds: null,
        outcome: null,
        evidenceCount: 0,
        escalated: false,
      },
      {
        contractId: C3,
        milestoneIndex: 0,
        raisedAt: 1765600000,
        resolvedAt: 1765700000,
        resolutionSeconds: 100000,
        outcome: "split",
        evidenceCount: 2,
        escalated: false,
      },
      {
        contractId: C2,
        milestoneIndex: 1,
        raisedAt: 1765551000,
        resolvedAt: 1765571000,
        resolutionSeconds: 20000,
        outcome: "refunded",
        evidenceCount: 0,
        escalated: true,
      },
      {
        contractId: C1,
        milestoneIndex: 0,
        raisedAt: 1765501000,
        resolvedAt: 1765511000,
        resolutionSeconds: 10000,
        outcome: "released",
        evidenceCount: 1,
        escalated: false,
      },
    ]);

    // Never expose party addresses on dispute rows
    const serializedDisputes = JSON.stringify(res.body.data.disputes);
    expect(serializedDisputes).not.toContain(CLIENT);
    expect(serializedDisputes).not.toContain(FREELANCER);
  });

  it("paginates through all disputes returning every row exactly once", async () => {
    // Seed 5 disputes (including 2 sharing the exact same raisedAt timestamp to exercise tie-breaking)
    for (let i = 0; i < 5; i++) {
      const cid = `C_PAGE_${i}`;
      const ts = i < 2 ? 1765600000 : 1765600000 + i * 1000;
      insertEvent(cid, "init", i * 10 + 1, ts - 100, JSON.stringify({ arbiter: ARBITER }));
      insertEvent(cid, "dispute", i * 10 + 2, ts, JSON.stringify({ milestone_index: i }));
      insertEvent(
        cid,
        i % 3 === 0 ? "arbsplit" : "resolve",
        i * 10 + 3,
        ts + 500,
        JSON.stringify({
          milestone_index: i,
          arbiter: ARBITER,
          amount: "100",
          paid_amount: i % 3 === 1 ? "0" : "100",
        }),
      );
    }

    const app = buildApp();
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;

    do {
      const res: request.Response = await request(app)
        .get(`/api/arbiters/${ARBITER}`)
        .query(cursor ? { limit: 2, cursor } : { limit: 2 })
        .expect(200);

      // Summary stays complete on every page
      expect(res.body.data.summary.disputes).toBe(5);
      for (const row of res.body.data.disputes) {
        seen.push(`${row.contractId}:${row.milestoneIndex}`);
      }
      cursor = res.body.data.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);

    expect(pages).toBe(3);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(seen).toEqual(["C_PAGE_4:4", "C_PAGE_3:3", "C_PAGE_2:2", "C_PAGE_1:1", "C_PAGE_0:0"]);
  });

  it("returns 200 with an empty list (not 404) for an unknown valid Stellar address", async () => {
    const app = buildApp();
    const res = await request(app).get(`/api/arbiters/${UNKNOWN_ARBITER}`).expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual({
      address: UNKNOWN_ARBITER,
      summary: {
        disputes: 0,
        open: 0,
        released: 0,
        refunded: 0,
        split: 0,
        escalated: 0,
      },
      disputes: [],
      nextCursor: null,
    });
  });

  it("returns 400 for an invalid address or invalid cursor", async () => {
    const app = buildApp();
    await request(app).get("/api/arbiters/not-an-address").expect(400);
    await request(app).get(`/api/arbiters/${ARBITER}`).query({ cursor: "bad!!!" }).expect(400);
    await request(app).get(`/api/arbiters/${ARBITER}`).query({ limit: 0 }).expect(400);
  });
});
