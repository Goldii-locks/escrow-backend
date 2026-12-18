import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import {
  buildWalletJobsQuery,
  closeDb,
  getJobsByWallet,
  initSchema,
  insertEvent,
  resetJobsByWalletCache,
  setDb,
} from "../src/indexer/db.js";
import jobRoutes from "../src/routes/jobs.js";
import { resetByWalletRateLimitBuckets } from "../src/middleware/rateLimiter.js";

const WALLET = "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX";
const PARTNER_A = "GB5CRPXUGXZCG6BESL4CM4F3VUAGQGFNYNBHPBRJAGLXXSRYJSEGZHUV";
const PARTNER_B = "GABNCQRZNTG6MMITD33VHFITKJZ5PSYW2XVEXMP52BSMTPLU7WORDQNT";
const ARBITER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

let testDb: Database.Database;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/jobs", jobRoutes);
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
  testDb.exec("DELETE FROM job_summary");
  resetJobsByWalletCache();
});

describe("GET /api/jobs/by-wallet/:address cursor paging & q search (#1180)", () => {
  it("cursor walk over 25 seeded jobs matches page-number walk and sets nextCursor to null on the last page", async () => {
    for (let i = 1; i <= 25; i++) {
      const padded = String(i).padStart(2, "0");
      // Include a few shared ledgers to verify contract_id tie-breaking
      const ledger = 100 + Math.floor((i - 1) / 2);
      insertEvent(
        `CJOB_${padded}`,
        "init",
        ledger,
        1700000000 + i,
        JSON.stringify({ client: WALLET, freelancer: PARTNER_A, arbiter: ARBITER }),
      );
    }

    const app = buildApp();

    // Walk by page numbers (limit=10 -> pages 1, 2, 3)
    const pageIds: string[] = [];
    for (const page of [1, 2, 3]) {
      const res = await request(app)
        .get(`/api/jobs/by-wallet/${WALLET}`)
        .query({ page, limit: 10 })
        .expect(200);
      expect(res.body.data.total).toBe(25);
      expect(res.body.data.page).toBe(page);
      expect(res.body.data.limit).toBe(10);
      if (page < 3) {
        expect(typeof res.body.data.nextCursor).toBe("string");
      } else {
        expect(res.body.data.nextCursor).toBeNull();
      }
      pageIds.push(...res.body.data.jobs.map((j: { contract_id: string }) => j.contract_id));
    }

    // Walk by cursor (limit=10)
    const cursorIds: string[] = [];
    let cursor: string | null = null;
    let hops = 0;

    do {
      const res: request.Response = await request(app)
        .get(`/api/jobs/by-wallet/${WALLET}`)
        .query(cursor ? { limit: 10, cursor } : { limit: 10 })
        .expect(200);
      expect(res.body.data.total).toBe(25);
      cursorIds.push(...res.body.data.jobs.map((j: { contract_id: string }) => j.contract_id));
      cursor = res.body.data.nextCursor;
      hops += 1;
    } while (cursor !== null && hops < 10);

    expect(hops).toBe(3);
    expect(cursorIds).toEqual(pageIds);
    expect(cursorIds).toHaveLength(25);
    expect(new Set(cursorIds).size).toBe(25);
  });

  it("does not repeat or skip rows when a new job is inserted between cursor requests", async () => {
    for (let i = 1; i <= 15; i++) {
      const padded = String(i).padStart(2, "0");
      insertEvent(
        `CSTABLE_${padded}`,
        "init",
        100 + i,
        1700000000 + i,
        JSON.stringify({ client: WALLET, freelancer: PARTNER_A, arbiter: ARBITER }),
      );
    }

    const app = buildApp();
    const first = await request(app)
      .get(`/api/jobs/by-wallet/${WALLET}`)
      .query({ limit: 10 })
      .expect(200);
    const firstIds = first.body.data.jobs.map((j: { contract_id: string }) => j.contract_id);
    expect(firstIds).toHaveLength(10);
    expect(first.body.data.nextCursor).toBeTruthy();

    // Insert a brand-new job at a higher ledger between page 1 and page 2
    insertEvent(
      "CSTABLE_NEW",
      "init",
      999,
      1700009999,
      JSON.stringify({ client: WALLET, freelancer: PARTNER_A, arbiter: ARBITER }),
    );

    const second = await request(app)
      .get(`/api/jobs/by-wallet/${WALLET}`)
      .query({ limit: 10, cursor: first.body.data.nextCursor })
      .expect(200);
    const secondIds = second.body.data.jobs.map((j: { contract_id: string }) => j.contract_id);

    expect(second.body.data.nextCursor).toBeNull();
    expect(secondIds).toHaveLength(5);

    const combined = [...firstIds, ...secondIds];
    // No duplicates, and all 15 original jobs are accounted for
    expect(new Set(combined).size).toBe(15);
    expect(combined).not.toContain("CSTABLE_NEW");
    for (let i = 1; i <= 15; i++) {
      expect(combined).toContain(`CSTABLE_${String(i).padStart(2, "0")}`);
    }
  });

  it("rejects invalid cursors with HTTP 400", async () => {
    const app = buildApp();
    await request(app)
      .get(`/api/jobs/by-wallet/${WALLET}`)
      .query({ cursor: "not-valid-base64!!!" })
      .expect(400);
    await request(app)
      .get(`/api/jobs/by-wallet/${WALLET}`)
      .query({ cursor: Buffer.from("{}", "utf8").toString("base64url") })
      .expect(400);
    await request(app)
      .get(`/api/jobs/by-wallet/${WALLET}`)
      .query({ cursor: "" })
      .expect(400);
  });

  it("filters by q as contract_id prefix or participant address prefix and updates total", async () => {
    insertEvent(
      "CALPHA0001",
      "init",
      100,
      1700000100,
      JSON.stringify({ client: WALLET, freelancer: PARTNER_A, arbiter: ARBITER }),
    );
    insertEvent(
      "CBETA00002",
      "init",
      200,
      1700000200,
      JSON.stringify({ client: WALLET, freelancer: PARTNER_B, arbiter: ARBITER }),
    );
    insertEvent(
      "CGAMMA0003",
      "init",
      300,
      1700000300,
      JSON.stringify({ client: WALLET, freelancer: PARTNER_A, arbiter: ARBITER }),
    );
    // Unrelated job for PARTNER_A without WALLET -> must never leak
    insertEvent(
      "CALPHA9999",
      "init",
      400,
      1700000400,
      JSON.stringify({ client: PARTNER_B, freelancer: PARTNER_A, arbiter: ARBITER }),
    );

    const app = buildApp();

    // q as contract_id prefix
    const byContract = await request(app)
      .get(`/api/jobs/by-wallet/${WALLET}`)
      .query({ q: "CALPHA" })
      .expect(200);
    expect(byContract.body.data.total).toBe(1);
    expect(byContract.body.data.jobs.map((j: { contract_id: string }) => j.contract_id)).toEqual([
      "CALPHA0001",
    ]);

    // q as another participant's full address -> jobs shared with PARTNER_A
    const byPartnerFull = await request(app)
      .get(`/api/jobs/by-wallet/${WALLET}`)
      .query({ q: PARTNER_A })
      .expect(200);
    expect(byPartnerFull.body.data.total).toBe(2);
    expect(
      byPartnerFull.body.data.jobs.map((j: { contract_id: string }) => j.contract_id),
    ).toEqual(["CGAMMA0003", "CALPHA0001"]);

    // q as participant prefix (first 6 chars of PARTNER_B)
    const byPartnerPrefix = await request(app)
      .get(`/api/jobs/by-wallet/${WALLET}`)
      .query({ q: PARTNER_B.slice(0, 6) })
      .expect(200);
    expect(byPartnerPrefix.body.data.total).toBe(1);
    expect(
      byPartnerPrefix.body.data.jobs.map((j: { contract_id: string }) => j.contract_id),
    ).toEqual(["CBETA00002"]);

    // Substring (not prefix) must NOT match
    const substring = await getJobsByWallet(WALLET, 1, 10, { q: "ALPHA" });
    expect(substring.total).toBe(0);
    expect(substring.jobs).toEqual([]);
  });

  it("returns 400 when q is shorter than 3 characters or longer than 56 characters", async () => {
    const app = buildApp();
    await request(app).get(`/api/jobs/by-wallet/${WALLET}`).query({ q: "" }).expect(400);
    await request(app).get(`/api/jobs/by-wallet/${WALLET}`).query({ q: "AB" }).expect(400);
    await request(app).get(`/api/jobs/by-wallet/${WALLET}`).query({ q: "  a " }).expect(400);
    await request(app)
      .get(`/api/jobs/by-wallet/${WALLET}`)
      .query({ q: "G".repeat(57) })
      .expect(400);
  });

  it("uses existing job_participants indexes in EXPLAIN QUERY PLAN for q searches", () => {
    const { ctes, params } = buildWalletJobsQuery(WALLET, { q: "GABNC" });
    const plan = testDb
      .prepare(`EXPLAIN QUERY PLAN ${ctes} SELECT COUNT(*) AS cnt FROM filtered_contracts`)
      .all(...params) as Array<{ detail: string }>;
    const details = plan.map((r) => r.detail).join("\n");

    expect(details).toContain("idx_job_participants_address");
    expect(details).toContain("sqlite_autoindex_job_participants_1");
    expect(details).not.toMatch(/SCAN(?: TABLE)? job_participants/);
  });
});
