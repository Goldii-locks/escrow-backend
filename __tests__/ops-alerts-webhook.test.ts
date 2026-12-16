import { jest } from "@jest/globals";
import Database from "better-sqlite3";

const mockSendOpsAlert = jest.fn();

jest.unstable_mockModule("../src/utils/ops-alerts.js", () => ({
  sendOpsAlert: mockSendOpsAlert,
}));

const {
  addSubscription,
  getSubscriptions,
  initSchema,
  setDb,
} = await import("../src/indexer/db.js");
const { deliverWebhooks } = await import("../src/indexer/webhook-delivery.js");
const {
  sendOpsAlert,
  setOpsAlertTransport,
  resetOpsAlertState,
} = await import("../src/utils/ops-alerts.js");

const CONTRACT_ID = "COPSALERTAUTO00000000000000000000000000000000000000000000001";
const WEBHOOK_URL = "https://example.com/hook";

describe("ops alert when a webhook subscription is auto-disabled (#1042)", () => {
  let testDb: Database.Database;
  const originalFetch = global.fetch;
  const originalDisableAfter = process.env.WEBHOOK_DISABLE_AFTER;

  beforeAll(() => {
    testDb = new Database(":memory:");
    setDb(testDb);
    initSchema();
  });

  afterAll(() => {
    testDb.close();
    global.fetch = originalFetch;
    if (originalDisableAfter === undefined) delete process.env.WEBHOOK_DISABLE_AFTER;
    else process.env.WEBHOOK_DISABLE_AFTER = originalDisableAfter;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    testDb.exec("DELETE FROM webhook_subscriptions");
    testDb.exec("DELETE FROM events");
    process.env.WEBHOOK_DISABLE_AFTER = "1";
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("fires sendOpsAlert once the failure threshold disables the subscription", async () => {
    addSubscription(CONTRACT_ID, WEBHOOK_URL, ["fund"]);
    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 500,
    }) as unknown as Response) as unknown as typeof fetch;

    testDb
      .prepare(
        `INSERT INTO events
           (contract_id, event_type, ledger_sequence, timestamp, data_json)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(CONTRACT_ID, "fund", 3000, 1700000000, "{}");

    const results = await deliverWebhooks(3000, 3000);

    expect(results).toHaveLength(1);
    expect(getSubscriptions()[0].disabled_at).not.toBeNull();
    const titles = mockSendOpsAlert.mock.calls.map(
      ([alert]) => (alert as { title: string }).title,
    );
    expect(titles).toContain("Webhook subscription auto-disabled");
  });
});

describe("ops alert delivery status handling (#1061)", () => {
  const originalFetch = global.fetch;
  const originalWebhookUrl = process.env.OPS_ALERT_WEBHOOK_URL;
  const originalSlackUrl = process.env.SLACK_WEBHOOK_URL;
  const originalDiscordUrl = process.env.DISCORD_WEBHOOK_URL;

  beforeEach(() => {
    jest.clearAllMocks();
    resetOpsAlertState();
    process.env.OPS_ALERT_WEBHOOK_URL = "https://hooks.example.com/ops";
    delete process.env.SLACK_WEBHOOK_URL;
    delete process.env.DISCORD_WEBHOOK_URL;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    setOpsAlertTransport(null);
    resetOpsAlertState();
    if (originalWebhookUrl === undefined) delete process.env.OPS_ALERT_WEBHOOK_URL;
    else process.env.OPS_ALERT_WEBHOOK_URL = originalWebhookUrl;
    if (originalSlackUrl === undefined) delete process.env.SLACK_WEBHOOK_URL;
    else process.env.SLACK_WEBHOOK_URL = originalSlackUrl;
    if (originalDiscordUrl === undefined) delete process.env.DISCORD_WEBHOOK_URL;
    else process.env.DISCORD_WEBHOOK_URL = originalDiscordUrl;
  });

  it("logs a warning with the status on a 500 and does not suppress an immediate retry", async () => {
    const fetchStub = jest.fn(async () => ({
      ok: false,
      status: 500,
    }) as unknown as Response);
    global.fetch = fetchStub as unknown as typeof fetch;

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await sendOpsAlert({
        title: "Test alert",
        message: "Something broke",
        severity: "error",
      });

      const warnCalls = warnSpy.mock.calls.map((args) =>
        args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "),
      );
      expect(
        warnCalls.some(
          (line) => line.includes("Ops alert delivery failed") && line.includes("500"),
        ),
      ).toBe(true);

      // Same alert sent again immediately must not be suppressed by the dedup window.
      await sendOpsAlert({
        title: "Test alert",
        message: "Something broke",
        severity: "error",
      });

      expect(fetchStub).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
