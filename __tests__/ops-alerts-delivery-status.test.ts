import { jest } from "@jest/globals";

const { sendOpsAlert, resetOpsAlertState, setOpsAlertTransport } = await import(
  "../src/utils/ops-alerts.js"
);
const { default: logger } = await import("../src/utils/logger.js");

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("ops alert delivery status handling (#1061)", () => {
  const originalFetch = global.fetch;
  const originalWebhookUrl = process.env.OPS_ALERT_WEBHOOK_URL;
  const originalSlackUrl = process.env.SLACK_WEBHOOK_URL;
  const originalDiscordUrl = process.env.DISCORD_WEBHOOK_URL;

  beforeEach(() => {
    resetOpsAlertState();
    setOpsAlertTransport(null);
    process.env.OPS_ALERT_WEBHOOK_URL = "https://hooks.example.com/ops";
    delete process.env.SLACK_WEBHOOK_URL;
    delete process.env.DISCORD_WEBHOOK_URL;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    resetOpsAlertState();
    jest.restoreAllMocks();
    if (originalWebhookUrl === undefined) delete process.env.OPS_ALERT_WEBHOOK_URL;
    else process.env.OPS_ALERT_WEBHOOK_URL = originalWebhookUrl;
    if (originalSlackUrl === undefined) delete process.env.SLACK_WEBHOOK_URL;
    else process.env.SLACK_WEBHOOK_URL = originalSlackUrl;
    if (originalDiscordUrl === undefined) delete process.env.DISCORD_WEBHOOK_URL;
    else process.env.DISCORD_WEBHOOK_URL = originalDiscordUrl;
  });

  it("logs a warning with the status on a 500 and does not suppress an immediate retry", async () => {
    const fetchStub = jest.fn(
      async () => ({ ok: false, status: 500 }) as unknown as Response,
    );
    global.fetch = fetchStub as unknown as typeof fetch;
    const warnSpy = jest.spyOn(logger, "warn").mockImplementation(() => logger);

    const alert = {
      title: "Test alert",
      details: "Something broke",
      severity: "critical" as const,
    };

    sendOpsAlert(alert);
    await flush();

    expect(fetchStub).toHaveBeenCalledTimes(1);
    const warned = warnSpy.mock.calls.some((call) => {
      const line = JSON.stringify(call);
      return line.includes("Ops alert delivery failed") && line.includes("500");
    });
    expect(warned).toBe(true);

    // A failed delivery must not start the dedup window.
    sendOpsAlert(alert);
    await flush();
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it("suppresses a repeat of an alert that was delivered successfully", async () => {
    const fetchStub = jest.fn(
      async () => ({ ok: true, status: 200 }) as unknown as Response,
    );
    global.fetch = fetchStub as unknown as typeof fetch;

    const alert = {
      title: "Delivered alert",
      details: "ok",
      severity: "warning" as const,
    };

    sendOpsAlert(alert);
    await flush();
    sendOpsAlert(alert);
    await flush();

    expect(fetchStub).toHaveBeenCalledTimes(1);
  });
});
