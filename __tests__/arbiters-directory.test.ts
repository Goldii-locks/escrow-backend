import fs from "node:fs";
import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { closeDb, initSchema, insertEvent, setDb } from "../src/indexer/db.js";
import arbiterRoutes from "../src/routes/arbiters.js";
import { resetByWalletRateLimitBuckets } from "../src/middleware/rateLimiter.js";

const CLIENT = "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX";
const FREELANCER = "GB5CRPXUGXZCG6BESL4CM4F3VUAGQGFNYNBHPBRJAGLXXSRYJSEGZHUV";

const ARB_ALPHA = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const ARB_BETA = "GABNCQRZNTG6MMITD33VHFITKJZ5PSYW2XVEXMP52BSMTPLU7WORDQNT";
const ARB_GAMMA = "GCODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX";
const ARB_REPLACED = "GDODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX";

let testDb: Database.Database;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/arbiters", arbiterRoutes);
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

describe("GET /api/arbiters (#1175)", () => {
  it("lists arbiters ordered by disputesResolved DESC then address ASC, including zero-dispute and replaced arbiters", async () => {
    // C1: ARB_BETA sits on job and resolves 2 disputes (1 resolve + 1 arbsplit)
    insertEvent("C1", "init", 10, 1765600000, JSON.stringify({ client: CLIENT, freelancer: FREELANCER, arbiter: ARB_BETA }));
    insertEvent("C1", "dispute", 11, 1765600100, JSON.stringify({ milestone_index: 0 }));
    insertEvent("C1", "resolve", 12, 1765600200, JSON.stringify({ milestone_index: 0, arbiter: ARB_BETA, amount: "100", paid_amount: "100" }));
    insertEvent("C1", "dispute", 13, 1765600300, JSON.stringify({ milestone_index: 1 }));
    insertEvent("C1", "arbsplit", 14, 1765700000, JSON.stringify({ milestone_index: 1, arbiter: ARB_BETA, amount: "100", paid_amount: "50" }));

    // C2: ARB_ALPHA sits on job with NO disputes -> appears with zero dispute counts
    insertEvent("C2", "init", 20, 1765650000, JSON.stringify({ client: CLIENT, freelancer: FREELANCER, arbiter: ARB_ALPHA }));

    // C3: ARB_REPLACED starts as arbiter, resolves milestone 0, then is replaced by ARB_GAMMA via arbchg;
    // ARB_GAMMA later handles milestone 1 dispute (split).
    // ARB_REPLACED keeps credit ONLY for the dispute they resolved (jobs=0, disputesResolved=1).
    // ARB_GAMMA gets jobs=1 and disputesResolved=1, splits=1.
    insertEvent("C3", "init", 30, 1765610000, JSON.stringify({ client: CLIENT, freelancer: FREELANCER, arbiter: ARB_REPLACED }));
    insertEvent("C3", "dispute", 31, 1765610100, JSON.stringify({ milestone_index: 0 }));
    insertEvent("C3", "resolve", 32, 1765610200, JSON.stringify({ milestone_index: 0, arbiter: ARB_REPLACED, amount: "100", paid_amount: "0" }));
    insertEvent("C3", "arbchg", 33, 1765620000, JSON.stringify({ old_arbiter: ARB_REPLACED, new_arbiter: ARB_GAMMA }));
    insertEvent("C3", "dispute", 34, 1765630000, JSON.stringify({ milestone_index: 1 }));
    insertEvent("C3", "arbsplit", 35, 1765640000, JSON.stringify({ milestone_index: 1, arbiter: ARB_GAMMA }));

    // C4: ARB_REPLACED replaced BEFORE any dispute by ARB_ALPHA -> ARB_ALPHA gets jobs=2, ARB_REPLACED gets no extra credit
    insertEvent("C4", "init", 40, 1765660000, JSON.stringify({ client: CLIENT, freelancer: FREELANCER, arbiter: ARB_REPLACED }));
    insertEvent("C4", "arbchg", 41, 1765660100, JSON.stringify({ old_arbiter: ARB_REPLACED, new_arbiter: ARB_ALPHA }));

    const app = buildApp();
    const res = await request(app).get("/api/arbiters").expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.data.nextCursor).toBeNull();
    expect(res.body.data.arbiters).toEqual([
      {
        address: ARB_BETA,
        jobs: 1,
        disputesRaised: 2,
        disputesResolved: 2,
        splits: 1,
        lastActiveAt: 1765700000,
      },
      // Tie on disputesResolved = 1 -> ordered by address ASC (GC... before GD...)
      {
        address: ARB_GAMMA,
        jobs: 1,
        disputesRaised: 1,
        disputesResolved: 1,
        splits: 1,
        lastActiveAt: 1765640000,
      },
      {
        address: ARB_REPLACED,
        jobs: 0,
        disputesRaised: 1,
        disputesResolved: 1,
        splits: 0,
        lastActiveAt: 1765610200,
      },
      // Zero disputes -> appears with zero counts
      {
        address: ARB_ALPHA,
        jobs: 2,
        disputesRaised: 0,
        disputesResolved: 0,
        splits: 0,
        lastActiveAt: 1765660100,
      },
    ]);
  });

  it("paginates stably with limit and cursor and rejects invalid cursors", async () => {
    insertEvent("C1", "init", 1, 1000, JSON.stringify({ arbiter: ARB_ALPHA }));
    insertEvent("C2", "init", 2, 1000, JSON.stringify({ arbiter: ARB_BETA }));
    insertEvent("C2", "dispute", 3, 1010, JSON.stringify({ milestone_index: 0 }));
    insertEvent("C2", "resolve", 4, 1020, JSON.stringify({ milestone_index: 0, arbiter: ARB_BETA }));
    insertEvent("C3", "init", 5, 1000, JSON.stringify({ arbiter: ARB_GAMMA }));

    const app = buildApp();
    const collected: string[] = [];
    let cursor: string | null = null;
    let pages = 0;

    do {
      const res: request.Response = await request(app)
        .get("/api/arbiters")
        .query(cursor ? { limit: 2, cursor } : { limit: 2 })
        .expect(200);
      for (const a of res.body.data.arbiters) {
        collected.push(a.address);
      }
      cursor = res.body.data.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);

    expect(pages).toBe(2);
    expect(collected).toEqual([ARB_BETA, ARB_ALPHA, ARB_GAMMA]);

    await request(app).get("/api/arbiters").query({ cursor: "not-valid-cursor" }).expect(400);
    await request(app).get("/api/arbiters").query({ limit: 0 }).expect(400);
    await request(app).get("/api/arbiters").query({ limit: 101 }).expect(400);
  });

  it("enforces rate limiting and is documented in docs/openapi.yaml", async () => {
    const app = buildApp();
    const first = await request(app).get("/api/arbiters").expect(200);
    expect(first.headers["x-ratelimit-limit"]).toBeDefined();

    for (let i = 1; i < 30; i++) {
      await request(app).get("/api/arbiters").expect(200);
    }
    const limited = await request(app).get("/api/arbiters").expect(429);
    expect(limited.body.success).toBe(false);

    const openapi = fs.readFileSync("docs/openapi.yaml", "utf8");
    expect(openapi).toContain("  /api/arbiters:");
  });
});
