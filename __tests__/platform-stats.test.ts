import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import {
  closeDb,
  deleteEventsInRange,
  getPlatformStats,
  initSchema,
  insertEvent,
  insertEventBatch,
  insertEventsWithDedup,
  insertHistoricalEventBatch,
  resetPlatformStatsCache,
  setDb,
  type EventRow,
} from "../src/indexer/db.js";
import { importFailoverRecoveryHistoricalRange } from "../src/indexer/failover-recovery.js";
import { scanPlatformTotals } from "../src/indexer/platform-stats.js";
import { pruneOldEvents } from "../src/indexer/sqlite_vacuum_cleaner.js";
import statsRoutes from "../src/routes/stats.js";

let testDb: Database.Database;

function buildApp() {
  const app = express();
  app.use("/api/stats", statsRoutes);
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
  testDb.exec("DELETE FROM events");
  testDb.exec("DELETE FROM platform_stats");
  testDb.exec("DELETE FROM job_participants");
  testDb.exec("DELETE FROM monitored_contracts");
  resetPlatformStatsCache();
});

describe("GET /api/stats (#960)", () => {
  it("returns aggregate stats across multiple tokens and dispute states", async () => {
    const c1 = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
    const c2 = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
    const t1 = "CTOKEN11111111111111111111111111111111111111111111111111";
    const t2 = "CTOKEN22222222222222222222222222222222222222222222222222";

    insertEvent(c1, "created", 1, 1, JSON.stringify({}));
    insertEvent(c2, "created", 2, 2, JSON.stringify({}));
    insertEvent(c1, "init", 3, 3, JSON.stringify({ token: t1 }));
    insertEvent(c2, "init", 4, 4, JSON.stringify({ token: t2 }));
    insertEvent(c1, "fund", 5, 5, JSON.stringify({ token: t1, amount: "100" }));
    insertEvent(c1, "msfund", 6, 6, JSON.stringify({ token: t1, amount: "50" }));
    insertEvent(c2, "fund", 7, 7, JSON.stringify({ token: t2, amount: "200" }));
    insertEvent(c1, "approve", 8, 8, JSON.stringify({ token: t1, amount: "30" }));
    insertEvent(c2, "claim", 9, 9, JSON.stringify({ token: t2, amount: "70" }));

    // open dispute on c1 milestone 0
    insertEvent(c1, "dispute", 10, 10, JSON.stringify({ milestone_index: 0 }));
    // resolved dispute on c2 milestone 0
    insertEvent(c2, "dispute", 11, 11, JSON.stringify({ milestone_index: 0 }));
    insertEvent(c2, "resolve", 12, 12, JSON.stringify({ milestone_index: 0 }));

    const res = await request(buildApp()).get("/api/stats").expect(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=60");
    expect(res.body.success).toBe(true);
    expect(res.body.data.escrows).toBe(2);
    expect(res.body.data.funded[t1]).toBe("150");
    expect(res.body.data.funded[t2]).toBe("200");
    expect(res.body.data.released[t1]).toBe("30");
    expect(res.body.data.released[t2]).toBe("70");
    expect(res.body.data.openDisputes).toBe(1);
    expect(typeof res.body.data.updatedAt).toBe("string");
  });
});

describe("platform_stats maintenance (#1085)", () => {
  const FACTORY = "CFACTORY";
  let ledger = 0;

  function ev(
    contractId: string,
    eventType: string,
    data: Record<string, unknown>,
  ): EventRow & { timestamp: number } {
    ledger += 1;
    return {
      contractId,
      eventType,
      ledgerSequence: ledger,
      timestamp: ledger,
      dataJson: JSON.stringify(data),
      eventId: `evt-${ledger}`,
    };
  }

  const currentTotals = () => {
    resetPlatformStatsCache();
    const { updatedAt: _updatedAt, ...totals } = getPlatformStats();
    return totals;
  };

  /** Stored totals must equal a full scan of events. */
  function expectConsistent() {
    const totals = currentTotals();
    expect(totals).toEqual(scanPlatformTotals(testDb));
    return totals;
  }

  beforeEach(() => {
    ledger = 0;
  });

  function sampleEvents(): EventRow[] {
    return [
      ev(FACTORY, "created", {}),
      ev(FACTORY, "created", {}),
      ev("C1", "init", { token: "T1" }),
      ev("C1", "fund", { amount: "170141183460469231731687303715884105727" }),
      ev("C2", "init", { token: "T1" }),
      ev("C2", "msfund", { total_amount: 25 }),
      ev("C1", "approve", { amount: "40" }),
      ev("C2", "claim", { token: "T2", amount: "5" }),
      ev("C1", "dispute", { milestone_index: 0 }),
      ev("C1", "dispute", { milestone_index: 1 }),
      ev("C1", "resolve", { milestone_index: 0 }),
      ev("C2", "deliver", { milestone_index: 0 }),
    ];
  }

  it("matches the reference scan after a batch insert", () => {
    insertEventBatch(sampleEvents(), 12);

    expect(expectConsistent()).toEqual({
      escrows: 2,
      // Larger than i128::MAX, so it cannot have gone through a 64-bit sum.
      funded: { T1: "170141183460469231731687303715884105752" },
      released: { T1: "40", T2: "5" },
      openDisputes: 1,
    });
  });

  it("is maintained by every insert path", async () => {
    insertHistoricalEventBatch([ev("C1", "fund", { token: "T1", amount: "1" })], {
      startLedger: 1,
      endLedger: 1,
    });
    expect(expectConsistent().funded).toEqual({ T1: "1" });

    insertEventsWithDedup([ev("C1", "fund", { token: "T1", amount: "2" })], {
      startLedger: 2,
      endLedger: 2,
    });
    expect(expectConsistent().funded).toEqual({ T1: "3" });

    await importFailoverRecoveryHistoricalRange({
      startLedger: 3,
      endLedger: 3,
      events: [ev("C1", "fund", { token: "T1", amount: "4" })],
    });
    expect(expectConsistent().funded).toEqual({ T1: "7" });
  });

  it("does not count a duplicate event twice", () => {
    const event = ev("C1", "fund", { token: "T1", amount: "10" });
    insertEventBatch([event], 1);
    insertEventBatch([event], 2);

    expect(expectConsistent().funded).toEqual({ T1: "10" });
  });

  it("attributes earlier amounts once the contract's token is indexed", () => {
    insertEventBatch([ev("C1", "approve", { amount: "10" })], 1);
    expect(expectConsistent().released).toEqual({ unknown: "10" });

    insertEventBatch([ev("C1", "init", { token: "T1" })], 2);
    expect(expectConsistent().released).toEqual({ T1: "10" });
  });

  it("reopens and resolves disputes", () => {
    insertEventBatch([ev("C1", "dispute", { milestone_index: 0 })], 1);
    expect(expectConsistent().openDisputes).toBe(1);
    insertEventBatch([ev("C1", "arbsplit", { milestone_index: 0 })], 2);
    expect(expectConsistent().openDisputes).toBe(0);
    insertEventBatch([ev("C1", "dispute", { milestone_index: 0 })], 3);
    expect(expectConsistent().openDisputes).toBe(1);
  });

  it("stays consistent when a ledger range is deleted and re-synced", () => {
    const events = sampleEvents();
    insertEventBatch(events, 12);
    const before = currentTotals();

    deleteEventsInRange(4, 9);
    expectConsistent();

    insertEventBatch(events, 12);
    const after = expectConsistent();
    expect(after.funded).toEqual(before.funded);
    expect(after.released).toEqual(before.released);
  });

  it("stays consistent when old events are pruned", () => {
    insertEventBatch(sampleEvents(), 12);
    testDb.exec("UPDATE events SET created_at = datetime('now', '-400 days') WHERE contract_id = 'C1'");

    pruneOldEvents(testDb, 365);

    expect(expectConsistent().released).toEqual({ T2: "5" });
  });

  it("rolls the stats back with the events", () => {
    insertEventBatch([ev("C1", "fund", { token: "T1", amount: "10" })], 1);

    const write = testDb.transaction(() => {
      insertEventBatch([ev("C1", "fund", { token: "T1", amount: "5" })], 2);
      throw new Error("abort");
    });
    expect(() => write()).toThrow("abort");

    expect(expectConsistent().funded).toEqual({ T1: "10" });
  });

  it("reads the totals without querying events", () => {
    insertEventBatch(sampleEvents(), 12);
    const expected = scanPlatformTotals(testDb);

    testDb.exec("ALTER TABLE events RENAME TO events_hidden");
    try {
      expect(currentTotals()).toEqual(expected);
    } finally {
      testDb.exec("ALTER TABLE events_hidden RENAME TO events");
    }
  });

  it("backfills existing events when the migration runs", () => {
    insertEventBatch(sampleEvents(), 12);
    testDb.exec("DROP TABLE platform_stats");
    testDb.exec("DELETE FROM schema_migrations WHERE version = 28");

    initSchema();

    expect(expectConsistent().escrows).toBe(2);
  });
});
