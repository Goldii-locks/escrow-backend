import Database from "better-sqlite3";
import { initSchema, setDb, insertEvent } from "../src/indexer/db.js";
import { OUTFLOW_EVENT_TYPES, reconcileContract } from "../src/indexer/reconciliation.js";

let testDb: Database.Database;
const CONTRACT = "CA3D5K7UXYZ123456789012345678901234567890123456789012345678901";
const TOKEN = "CTOKEN000000000000000000000000000000000000000000000000000000001";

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
  testDb.exec("DELETE FROM monitored_contracts");
  testDb.exec("DELETE FROM reconciliation_results");
  testDb
    .prepare("INSERT INTO monitored_contracts (contract_id, active) VALUES (?, 1)")
    .run(CONTRACT);
});

function seedFund(amount: string) {
  insertEvent(CONTRACT, "fund", 100, 1000, JSON.stringify({ token: TOKEN, total_amount: amount }));
}

describe("reconciliation outflow event types (#1153)", () => {
  it("outflow topic list matches contract-emitted outflow events", () => {
    // Grounded against contracts/milestone-escrow/src/lib.rs event topics.
    // splitref/epspltref are not emitted by the contract and must not appear.
    expect([...OUTFLOW_EVENT_TYPES].sort()).toEqual(
      [
        "admovrf",
        "admovrls",
        "admstrm",
        "adtxrls",
        "approve",
        "arbsplit",
        "claim",
        "cxlspref",
        "msadmref",
        "msadmrel",
        "overdue",
        "sweep",
        "withdraw",
      ].sort(),
    );
  });

  const cases: Array<{
    type: string;
    data: Record<string, unknown>;
    outflow: bigint;
  }> = [
    { type: "approve", data: { amount: "100" }, outflow: 100n },
    { type: "claim", data: { amount: "100" }, outflow: 100n },
    {
      type: "arbsplit",
      data: { client_refund: "40", freelancer_payout: "50", arbiter_fee_amount: "10" },
      outflow: 100n,
    },
    {
      type: "cxlspref",
      data: { client_refund: "60", freelancer_payout: "40", total_amount: "100" },
      outflow: 100n,
    },
    {
      type: "admstrm",
      data: { client_refund: "30", freelancer_payout: "70" },
      outflow: 100n,
    },
    {
      type: "adtxrls",
      data: { net_amount: "90", tax_amount: "10" },
      outflow: 100n,
    },
    { type: "admovrls", data: { amount: "100" }, outflow: 100n },
    { type: "admovrf", data: { amount: "100" }, outflow: 100n },
    { type: "msadmrel", data: { amount: "100" }, outflow: 100n },
    { type: "msadmref", data: { amount: "100" }, outflow: 100n },
  ];

  it.each(cases)(
    "reconciles to a match for $type using real field names",
    async ({ type, data, outflow }) => {
      seedFund("1000");
      insertEvent(CONTRACT, type, 101, 1100, JSON.stringify({ token: TOKEN, ...data }));

      const result = await reconcileContract(CONTRACT, async () => 1000n - outflow);

      expect(result.status).toBe("match");
      expect(result.outflow_total).toBe(outflow.toString());
      expect(result.expected_balance).toBe((1000n - outflow).toString());
      expect(result.error).toBeNull();
    },
  );

  it("does not count a cxlspref preview as an outflow", async () => {
    seedFund("1000");
    insertEvent(
      CONTRACT,
      "cxlspref",
      101,
      1100,
      JSON.stringify({
        token: TOKEN,
        client_refund: "60",
        freelancer_payout: "40",
        total_amount: "100",
        applied: false,
      }),
    );

    const result = await reconcileContract(CONTRACT, async () => 1000n);

    expect(result.status).toBe("match");
    expect(result.outflow_total).toBe("0");
  });
});
