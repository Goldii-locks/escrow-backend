import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { StrKey } from "@stellar/stellar-sdk";
import {
  initSchema,
  insertEvent,
  setDb,
  getEventsByContract,
} from "../src/indexer/db.js";

// ---------------------------------------------------------------------------
// Shared DB setup
// ---------------------------------------------------------------------------

let testDb: Database.Database;

beforeAll(() => {
  testDb = new Database(":memory:");
  setDb(testDb);
  initSchema();
});

afterAll(() => {
  testDb.close();
});

beforeEach(() => {
  testDb.exec("DELETE FROM events");
});

// ---------------------------------------------------------------------------
// Unit tests: getEventsByContract()
// ---------------------------------------------------------------------------

describe("getEventsByContract() – unit", () => {
  const CONTRACT_A = "CA3D5K7UXYZ123456789012345678901234567890123456789012345678901";

  it("returns empty result when no events exist for contract", () => {
    const result = getEventsByContract("CUNKNOWN");
    expect(result.total).toBe(0);
    expect(result.events).toHaveLength(0);
    expect(result.page).toBe(1);
    expect(result.limit).toBe(10);
  });

  it("returns a single event for a contract", () => {
    insertEvent(CONTRACT_A, "initialized", 100, 1000, JSON.stringify({ client: "GCLIENT" }));

    const result = getEventsByContract(CONTRACT_A);
    expect(result.total).toBe(1);
    expect(result.events).toHaveLength(1);
    expect(result.events[0].event_type).toBe("initialized");
    expect(result.events[0].ledger_sequence).toBe(100);
    expect(result.events[0].timestamp).toBe(1000);
  });

  it("returns multiple events in chronological order", () => {
    insertEvent(CONTRACT_A, "initialized", 100, 1000, JSON.stringify({ client: "GCLIENT" }));
    insertEvent(CONTRACT_A, "funded", 200, 2000, JSON.stringify({ client: "GCLIENT" }));
    insertEvent(CONTRACT_A, "approved", 300, 3000, JSON.stringify({ client: "GCLIENT" }));

    const result = getEventsByContract(CONTRACT_A);
    expect(result.total).toBe(3);
    expect(result.events.map((e: any) => e.event_type)).toEqual([
      "initialized",
      "funded",
      "approved",
    ]);
    expect(result.events.map((e: any) => e.ledger_sequence)).toEqual([100, 200, 300]);
  });

  it("does not return events from other contracts", () => {
    const CONTRACT_B = "CB3D5K7UXYZ123456789012345678901234567890123456789012345678902";
    insertEvent(CONTRACT_A, "initialized", 100, 1000, JSON.stringify({ client: "GCLIENT" }));
    insertEvent(CONTRACT_B, "initialized", 200, 2000, JSON.stringify({ client: "GCLIENT2" }));

    const resultA = getEventsByContract(CONTRACT_A);
    expect(resultA.total).toBe(1);

    const resultB = getEventsByContract(CONTRACT_B);
    expect(resultB.total).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Pagination
  // -------------------------------------------------------------------------

  function seedFiveEvents() {
    for (let i = 1; i <= 5; i++) {
      insertEvent(CONTRACT_A, `event${i}`, i * 10, i * 100, JSON.stringify({ i }));
    }
  }

  it("pagination: page=1 limit=2 returns first 2 of 5 events", () => {
    seedFiveEvents();

    const p1 = getEventsByContract(CONTRACT_A, 1, 2);
    expect(p1.total).toBe(5);
    expect(p1.events).toHaveLength(2);
    expect(p1.events[0].event_type).toBe("event1");
    expect(p1.events[1].event_type).toBe("event2");
    expect(p1.page).toBe(1);
    expect(p1.limit).toBe(2);
  });

  it("pagination: page=2 limit=2 returns events 3-4 of 5", () => {
    seedFiveEvents();

    const p2 = getEventsByContract(CONTRACT_A, 2, 2);
    expect(p2.total).toBe(5);
    expect(p2.events).toHaveLength(2);
    expect(p2.events[0].event_type).toBe("event3");
    expect(p2.events[1].event_type).toBe("event4");
    expect(p2.page).toBe(2);
  });

  it("pagination: last page returns remaining events", () => {
    seedFiveEvents();

    const p3 = getEventsByContract(CONTRACT_A, 3, 2);
    expect(p3.total).toBe(5);
    expect(p3.events).toHaveLength(1);
    expect(p3.events[0].event_type).toBe("event5");
  });

  it("pagination: page beyond total returns empty events array", () => {
    seedFiveEvents();

    const p = getEventsByContract(CONTRACT_A, 99, 10);
    expect(p.total).toBe(5);
    expect(p.events).toHaveLength(0);
  });

  it("pagination: 25 events in the same ledger return each event exactly once across 3 pages (#706)", () => {
    for (let i = 1; i <= 25; i++) {
      insertEvent(CONTRACT_A, `event${i}`, 100, i, JSON.stringify({ i }));
    }

    const seen = new Set<number>();
    for (let page = 1; page <= 3; page++) {
      const p = getEventsByContract(CONTRACT_A, page, 10);
      expect(p.total).toBe(25);
      for (const e of p.events) {
        expect(seen.has(e.id)).toBe(false);
        seen.add(e.id);
      }
    }
    expect(seen.size).toBe(25);
  });
});

// ---------------------------------------------------------------------------
// HTTP integration tests: GET /api/jobs/:contractId/history
// ---------------------------------------------------------------------------


/** A well-formed contract ID; the history route validates it (#612). */
function validContractId(n: number): string {
  return StrKey.encodeContract(Buffer.alloc(32, n));
}

describe("GET /api/jobs/:contractId/history – HTTP", () => {
  let app: express.Express;

  beforeAll(async () => {
    const { default: router } = await import("../src/routes/jobs.js");
    app = express();
    app.use(express.json());
    app.use("/api/jobs", router);
  });

  it("returns success:true with events array and pagination fields", async () => {
    const cid = validContractId(1);
    insertEvent(cid, "initialized", 1, 100, JSON.stringify({ client: "GCLIENT" }));

    const res = await request(app)
      .get(`/api/jobs/${cid}/history?includeTotal=true`)
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data.events)).toBe(true);
    expect(res.body.data.events).toHaveLength(1);
    expect(res.body.data.events[0].eventType).toBe("initialized");
    expect(res.body.data.total).toBeDefined();
    expect(res.body.data.page).toBeDefined();
    expect(res.body.data.limit).toBeDefined();
  });

  // #1091: a contract this deployment does not serve is rejected before the
  // query runs; a served contract with no indexed events still pages empty.
  it("returns 404 for a contract this deployment does not serve (#1091)", async () => {
    const res = await request(app)
      .get(`/api/jobs/${validContractId(99)}/history?includeTotal=true`)
      .expect(404);

    expect(res.body).toEqual({ success: false, error: "Contract not found" });
  });

  it("returns empty events array for a served contract with no events", async () => {
    const cid = validContractId(98);
    const original = process.env.CONTRACT_ID;
    process.env.CONTRACT_ID = cid;
    try {
      const res = await request(app)
        .get(`/api/jobs/${cid}/history?includeTotal=true`)
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(res.body.data.events).toHaveLength(0);
      expect(res.body.data.total).toBe(0);
    } finally {
      if (original === undefined) delete process.env.CONTRACT_ID;
      else process.env.CONTRACT_ID = original;
    }
  });

  it("returns events in chronological order", async () => {
    const cid = validContractId(2);
    insertEvent(cid, "initialized", 10, 1000, JSON.stringify({ client: "GCLIENT" }));
    insertEvent(cid, "funded", 20, 2000, JSON.stringify({ client: "GCLIENT" }));
    insertEvent(cid, "approved", 30, 3000, JSON.stringify({ client: "GCLIENT" }));

    const res = await request(app)
      .get(`/api/jobs/${cid}/history`)
      .expect(200);

    expect(res.body.data.events).toHaveLength(3);
    expect(res.body.data.events.map((e: any) => e.eventType)).toEqual([
      "initialized",
      "funded",
      "approved",
    ]);
  });

  it("respects ?page=1&limit=2 query params", async () => {
    const cid = validContractId(3);
    for (let i = 1; i <= 4; i++) {
      insertEvent(cid, `event${i}`, i, i * 100, JSON.stringify({ i }));
    }

    const res = await request(app)
      .get(`/api/jobs/${cid}/history?page=1&limit=2&includeTotal=true`)
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.data.events).toHaveLength(2);
    expect(res.body.data.total).toBe(4);
    expect(res.body.data.page).toBe(1);
    expect(res.body.data.limit).toBe(2);
  });

  it("each event entry has the expected shape", async () => {
    const cid = validContractId(4);
    insertEvent(cid, "funded", 50, 5000, JSON.stringify({ client: "GCLIENT" }));

    const res = await request(app)
      .get(`/api/jobs/${cid}/history`)
      .expect(200);

    const event = res.body.data.events[0];
    expect(Object.keys(event).sort()).toEqual([
      "data",
      "eventId",
      "eventType",
      "ledger",
      "timestamp",
      "txHash",
    ]);
    expect(event.eventType).toBe("funded");
    expect(event.ledger).toBe(50);
    expect(event.timestamp).toBe(5000);
    expect(event.data).toEqual({ client: "GCLIENT" });
    expect(event.txHash).toBeNull();
  });
});
