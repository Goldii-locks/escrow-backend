import { jest } from "@jest/globals";
import express from "express";

const PATH_TOKEN = "path-token-s3cr3t";
const QUERY_KEY = "query-key-s3cr3t";
const SECRET_RPC_URL = `https://rpc.example.com:8443/v1/${PATH_TOKEN}?key=${QUERY_KEY}`;
const REDACTED_RPC_URL = "https://rpc.example.com:8443";

// soroban-call.ts reads the URL at module load, so set it before importing.
process.env.SOROBAN_RPC_URL = SECRET_RPC_URL;

const { main } = await import("../src/index.js");
const { assertRpcNetworkMatches } = await import("../src/routes/jobs/shared.js");
const { server } = await import("../src/utils/soroban-call.js");
const { config } = await import("../src/config.js");
const { default: logger } = await import("../src/utils/logger.js");
const { redactUrl, redactUrlsInText } = await import("../src/utils/log-redaction.js");
const { buildOpsAlertPayload, resetOpsAlertState, setOpsAlertTransport } = await import(
  "../src/utils/ops-alerts.js"
);
const { logPollDiagnostics, recordFailoverRecoverySuccess, recordFailoverRecoveryFailure } =
  await import("../src/indexer/failover-recovery.js");

function expectNoSecrets(output: string): void {
  expect(output).not.toContain(PATH_TOKEN);
  expect(output).not.toContain(QUERY_KEY);
}

describe("redactUrl (#1074)", () => {
  it.each([
    [SECRET_RPC_URL, REDACTED_RPC_URL],
    ["https://rpc.example.com", "https://rpc.example.com"],
    ["https://user:pass@rpc.example.com/v1#frag", "https://rpc.example.com"],
    ["http://localhost:8000/soroban/rpc", "http://localhost:8000"],
    ["http://[::1]:8000/rpc", "http://[::1]:8000"],
    ["not a url with-a-secret", "[invalid-url]"],
    ["mailto:secret", "[invalid-url]"],
    ["", "[invalid-url]"],
  ])("reduces %s to %s", (url, expected) => {
    expect(redactUrl(url)).toBe(expected);
  });

  it("redacts URLs embedded in text and keeps the rest", () => {
    expect(redactUrlsInText(`POST ${SECRET_RPC_URL} failed, see (https://a.example/x).`)).toBe(
      `POST ${REDACTED_RPC_URL} failed, see (https://a.example).`,
    );
    expect(redactUrlsInText("connect ECONNREFUSED 127.0.0.1:8000")).toBe(
      "connect ECONNREFUSED 127.0.0.1:8000",
    );
  });
});

describe("RPC URL secrets in logs and alerts (#1074)", () => {
  const logged: unknown[][] = [];

  beforeEach(() => {
    logged.length = 0;
    for (const level of ["error", "warn", "info", "debug"] as const) {
      jest.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
        logged.push(args);
        return logger;
      }) as never);
    }
    process.env.OPS_ALERT_WEBHOOK_URL = "https://hooks.example.com/ops";
    resetOpsAlertState();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetOpsAlertState();
    delete process.env.OPS_ALERT_WEBHOOK_URL;
  });

  it("keeps them out of the log and the ops alert when the startup check fails", async () => {
    jest
      .spyOn(server, "getNetwork")
      .mockRejectedValue(new Error(`request to ${SECRET_RPC_URL} failed`));
    const alerts: string[] = [];
    setOpsAlertTransport((_url, alert) => {
      alerts.push(buildOpsAlertPayload(alert).text);
    });
    const exit = jest.fn();

    await main({
      createApp: () => express(),
      runMigrations: jest.fn(),
      markIndexerStarted: jest.fn(),
      startPoller: jest.fn(),
      startReconciliationJob: jest.fn(),
      registerShutdownHandlers: jest.fn(),
      listen: jest.fn() as never,
      exit,
    });

    expect(exit).toHaveBeenCalledWith(1);

    const logOutput = JSON.stringify(logged);
    expect(logOutput).toContain("Startup network check failed");
    expect(logOutput).toContain(REDACTED_RPC_URL);
    expectNoSecrets(logOutput);

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain(REDACTED_RPC_URL);
    expectNoSecrets(alerts[0]);
  });

  it("keeps them out of the success log", async () => {
    jest
      .spyOn(server, "getNetwork")
      .mockResolvedValue({
        passphrase: process.env.SOROBAN_NETWORK_PASSPHRASE || config.networkPassphrase,
      } as Awaited<ReturnType<typeof server.getNetwork>>);

    await assertRpcNetworkMatches();

    expect(logged).toContainEqual([
      "RPC network verified",
      expect.objectContaining({ rpc: REDACTED_RPC_URL }),
    ]);
    expectNoSecrets(JSON.stringify(logged));
  });

  it("keeps them out of the failover node logs", () => {
    logPollDiagnostics(SECRET_RPC_URL, Date.now(), 10);
    recordFailoverRecoveryFailure("query", { error: "boom" });
    recordFailoverRecoverySuccess({ operation: "query", nodeUrl: SECRET_RPC_URL });

    const output = JSON.stringify(logged);
    expect(output).toContain(REDACTED_RPC_URL);
    expectNoSecrets(output);
  });
});
