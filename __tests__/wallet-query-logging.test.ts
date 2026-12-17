/**
 * Wallet lookup logging: rejected queries are logged in bounded form (#1082)
 * and wallet activity logs each event once (#1083).
 */
import { jest } from "@jest/globals";
import request from "supertest";
import express from "express";

const mockLogger = {
  info: jest.fn<(...args: unknown[]) => void>(),
  warn: jest.fn<(...args: unknown[]) => void>(),
  error: jest.fn<(...args: unknown[]) => void>(),
  debug: jest.fn<(...args: unknown[]) => void>(),
};

jest.unstable_mockModule("../src/utils/logger.js", () => ({ default: mockLogger }));

const { default: Database } = await import("better-sqlite3");
const { setDb, initSchema } = await import("../src/indexer/db.js");
const { default: jobRoutes } = await import("../src/routes/jobs.js");
const { default: walletRoutes } = await import("../src/routes/wallets.js");
const { resetByWalletRateLimitBuckets } = await import("../src/middleware/rateLimiter.js");

const ADDRESS = "GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX";
const FOUR_KB = "x".repeat(4096);
const BY_WALLET = `/api/jobs/by-wallet/${ADDRESS}`;
const ACTIVITY = `/api/wallets/${ADDRESS}/activity`;

const app = express();
app.use("/api/jobs", jobRoutes);
app.use("/api/wallets", walletRoutes);

const testDb = new Database(":memory:");

beforeAll(() => {
  setDb(testDb);
  initSchema();
});

afterAll(() => {
  testDb.close();
});

beforeEach(() => {
  jest.clearAllMocks();
  resetByWalletRateLimitBuckets();
});

/** The warning with this message, rendered as a production JSON log line. */
function warnLine(message: string): string {
  const calls = mockLogger.warn.mock.calls.filter((call) => call[0] === message);
  expect(calls).toHaveLength(1);
  return JSON.stringify({
    ...(calls[0][1] as Record<string, unknown>),
    level: "warn",
    message,
    service: "escrow-backend",
    timestamp: new Date(0).toISOString(),
  });
}

describe("rejected wallet queries are logged in bounded form (#1082)", () => {
  it.each([
    ["by-wallet", BY_WALLET, "role", "Invalid by-wallet query"],
    ["wallet activity", ACTIVITY, "since", "Invalid wallet activity query"],
  ])("%s: names the parameter without its 4 KB value", async (_route, path, param, message) => {
    await request(app).get(path).query({ [param]: FOUR_KB }).expect(400);

    const line = warnLine(message);
    expect(Buffer.byteLength(line, "utf8")).toBeLessThan(500);
    expect(JSON.parse(line)).toMatchObject({ queryKeys: [param], issuePaths: [param] });
    expect(line).not.toContain("xxxx");
  });

  it.each([
    ["by-wallet", BY_WALLET, "Invalid by-wallet query"],
    ["wallet activity", ACTIVITY, "Invalid wallet activity query"],
  ])("%s: bounds long and numerous parameter names", async (_route, path, message) => {
    const extra = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`k${i}${"y".repeat(60)}`, "1"]),
    );
    await request(app).get(path).query({ ...extra, limit: "0" }).expect(400);

    const line = warnLine(message);
    expect(Buffer.byteLength(line, "utf8")).toBeLessThan(500);
    expect(JSON.parse(line)).toMatchObject({ queryKeyCount: 51, issuePaths: ["limit"] });
  });
});

describe("wallet activity logs each event once (#1083)", () => {
  it("writes two lines in total, with no full address at info", async () => {
    await request(app).get(ACTIVITY).expect(200);

    const about = (calls: unknown[][]) =>
      calls.map((call) => String(call[0])).filter((message) => /wallet activity/i.test(message));

    expect(about(mockLogger.info.mock.calls)).toEqual([
      "Fetching wallet activity",
      "Wallet activity lookup completed",
    ]);
    // At LOG_LEVEL=debug both levels are written, so debug must add nothing.
    expect(about(mockLogger.debug.mock.calls)).toEqual([]);
    expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain(ADDRESS);
    expect(JSON.stringify(mockLogger.info.mock.calls)).toContain("GAOD\u2026VZRX");
  });
});
