import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import {
  buildAdminOverviewQueries,
  closeDb,
  getAdminOverview,
  initSchema,
  insertEvent,
  resetAdminOverviewCache,
  setDb,
} from "../src/indexer/db.js";
import adminRoutes from "../src/routes/admin.js";
import statsRoutes from "../src/routes/stats.js";

const DAY_SEC = 86_400;
const TOKEN_A = "CTOKENAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const TOKEN_B = "CTOKENBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

// Anchor timestamp: 2026-12-18T12:00:00Z
const NOW_MS = Date.UTC(2026, 11, 18, 12, 0, 0);
const TODAY_START_SEC = Math.floor(NOW_MS / 1000 / DAY_SEC) * DAY_SEC;

let testDb: Database.Database;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/admin", adminRoutes);
  app.use("/api/stats", statsRoutes);
  return app;
}

beforeAll(() => {
  process.env.ADMIN_API_KEY = "test-admin-overview-key";
  testDb = new Database(":memory:");
  setDb(testDb);
  initSchema();
});

afterAll(() => {
  closeDb();
  delete process.env.ADMIN_API_KEY;
});

beforeEach(() => {
  testDb.exec("DELETE FROM events");
  testDb.exec("DELETE FROM job_participants");
  testDb.exec("DELETE FROM job_summary");
  testDb.exec("DELETE FROM platform_stats");
  resetAdminOverviewCache();
});

describe("getAdminOverview() & GET /api/admin/overview (#1174)", () => {
  it("computes open, closed, and disputed job counts matching by-wallet rules and a 30-day series", () => {
    const day0 = TODAY_START_SEC - 29 * DAY_SEC + 3600; // oldest day in window
    const day25 = TODAY_START_SEC - 4 * DAY_SEC + 3600;
    const today = TODAY_START_SEC + 3600;
    const tooOld = TODAY_START_SEC - 35 * DAY_SEC + 3600; // outside 30-day window

    // C_OLD: created 35 days ago, still open -> counted in jobs.open, excluded from 30-day series
    insertEvent("C_OLD", "init", 1, tooOld, JSON.stringify({ token: TOKEN_A }));
    insertEvent("C_OLD", "fund", 2, tooOld, JSON.stringify({ amount: "999" }));

    // C1: created on day 0, funded + partially approved, still open (latest = approve is non-terminal)
    insertEvent("C1", "init", 10, day0, JSON.stringify({ token: TOKEN_A }));
    insertEvent(
      "C1",
      "fund",
      11,
      day0,
      JSON.stringify({ amount: "170141183460469231731687303715884105720" }),
    );
    insertEvent("C1", "approve", 12, day25, JSON.stringify({ amount: "500" }));

    // C2: created on day 25, funded with TOKEN_B, disputed and NOT resolved -> open + disputed
    insertEvent("C2", "init", 20, day25, JSON.stringify({ token: TOKEN_B }));
    insertEvent("C2", "msfund", 21, day25, JSON.stringify({ token: TOKEN_B, amount: "250" }));
    insertEvent("C2", "dispute", 22, day25, JSON.stringify({ milestone_index: 0 }));

    // C3: created today, funded + claimed + resolved (terminal) -> closed, dispute resolved
    insertEvent("C3", "init", 30, today, JSON.stringify({ token: TOKEN_A }));
    insertEvent("C3", "fund", 31, today, JSON.stringify({ amount: "100" }));
    insertEvent("C3", "claim", 32, today, JSON.stringify({ amount: "40" }));
    insertEvent("C3", "dispute", 33, today, JSON.stringify({ milestone_index: 1 }));
    insertEvent("C3", "resolve", 34, today, JSON.stringify({ milestone_index: 1 }));

    const overview = getAdminOverview(NOW_MS);

    // Job counts: C_OLD (open), C1 (open), C2 (open & disputed), C3 (closed)
    expect(overview.jobs).toEqual({
      open: 3,
      closed: 1,
      disputed: 1,
    });

    // Exactly 30 days, oldest first
    expect(overview.days).toHaveLength(30);
    expect(overview.days[0].date).toBe("2026-11-19");
    expect(overview.days[29].date).toBe("2026-12-18");

    // Oldest day (index 0): C1 init + huge i128 fund (inherits TOKEN_A from init)
    expect(overview.days[0]).toEqual({
      date: "2026-11-19",
      jobsCreated: 1,
      funded: { [TOKEN_A]: "170141183460469231731687303715884105720" },
      released: {},
    });

    // Quiet day (index 1): zeros
    expect(overview.days[1]).toEqual({
      date: "2026-11-20",
      jobsCreated: 0,
      funded: {},
      released: {},
    });

    // Day 25 (index 25 = 2026-12-14): C2 init + TOKEN_B msfund, C1 TOKEN_A approve
    expect(overview.days[25]).toEqual({
      date: "2026-12-14",
      jobsCreated: 1,
      funded: { [TOKEN_B]: "250" },
      released: { [TOKEN_A]: "500" },
    });

    // Today (index 29 = 2026-12-18): C3 init + fund + claim
    expect(overview.days[29]).toEqual({
      date: "2026-12-18",
      jobsCreated: 1,
      funded: { [TOKEN_A]: "100" },
      released: { [TOKEN_A]: "40" },
    });
  });

  it("caches results for 5 minutes", () => {
    insertEvent("C_CACHE", "init", 1, TODAY_START_SEC + 100, JSON.stringify({ token: TOKEN_A }));
    const first = getAdminOverview(NOW_MS);
    expect(first.jobs.open).toBe(1);

    // Insert another job within the 5-minute TTL window -> cached value returned
    insertEvent("C_CACHE_2", "init", 2, TODAY_START_SEC + 200, JSON.stringify({ token: TOKEN_A }));
    const cached = getAdminOverview(NOW_MS + 60_000);
    expect(cached.jobs.open).toBe(1);

    // After 5 minutes -> recomputed
    const refreshed = getAdminOverview(NOW_MS + 5 * 60_000 + 1);
    expect(refreshed.jobs.open).toBe(2);
  });

  it("uses existing indexes in EXPLAIN QUERY PLAN", () => {
    const q = buildAdminOverviewQueries(NOW_MS);

    const jobStatesPlan = (
      testDb.prepare(`EXPLAIN QUERY PLAN ${q.jobStatesSql}`).all(...q.jobStatesParams) as Array<{
        detail: string;
      }>
    )
      .map((r) => r.detail)
      .join("\n");
    expect(jobStatesPlan).toContain("idx_events_contract_ledger");
    expect(jobStatesPlan).not.toMatch(/SCAN(?: TABLE)? events$/m);

    const disputesPlan = (
      testDb
        .prepare(`EXPLAIN QUERY PLAN ${q.openDisputesSql}`)
        .all(...q.openDisputesParams) as Array<{ detail: string }>
    )
      .map((r) => r.detail)
      .join("\n");
    expect(disputesPlan).toContain("idx_events_event_type");

    const dailyPlan = (
      testDb
        .prepare(`EXPLAIN QUERY PLAN ${q.dailyEventsSql}`)
        .all(...q.dailyEventsParams) as Array<{ detail: string }>
    )
      .map((r) => r.detail)
      .join("\n");
    expect(dailyPlan).toContain("idx_events_event_type");

    const tokenPlan = (
      testDb.prepare(`EXPLAIN QUERY PLAN ${q.contractTokenSql}`).all("C1") as Array<{
        detail: string;
      }>
    )
      .map((r) => r.detail)
      .join("\n");
    expect(tokenPlan).toContain("idx_events_contract_ledger");
    expect(tokenPlan).not.toMatch(/SCAN(?: TABLE)? events$/m);
  });

  it("requires admin key on GET /api/admin/overview and serves the same body publicly on GET /api/stats/overview", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    insertEvent("C_HTTP", "init", 1, nowSec, JSON.stringify({ token: TOKEN_A }));
    insertEvent("C_HTTP", "fund", 2, nowSec, JSON.stringify({ amount: "1000" }));

    const app = buildApp();

    // Missing key -> 401
    await request(app).get("/api/admin/overview").expect(401);

    // Wrong key -> 401
    await request(app)
      .get("/api/admin/overview")
      .set("x-api-key", "wrong-key")
      .expect(401);

    // Valid admin key -> 200
    const adminRes = await request(app)
      .get("/api/admin/overview")
      .set("x-api-key", "test-admin-overview-key")
      .expect(200);

    expect(adminRes.body.success).toBe(true);
    expect(adminRes.body.data.jobs).toEqual({ open: 1, closed: 0, disputed: 0 });
    expect(adminRes.body.data.days).toHaveLength(30);
    expect(adminRes.body.data.days[29].jobsCreated).toBe(1);
    expect(adminRes.body.data.days[29].funded).toEqual({ [TOKEN_A]: "1000" });

    // Public mirror at GET /api/stats/overview -> 200 without admin key
    const statsRes = await request(app).get("/api/stats/overview").expect(200);
    expect(statsRes.headers["cache-control"]).toBe("public, max-age=300");
    expect(statsRes.body.success).toBe(true);
    expect(statsRes.body.data).toEqual(adminRes.body.data);
  });
});
