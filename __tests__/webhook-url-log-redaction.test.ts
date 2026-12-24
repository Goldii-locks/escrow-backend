/**
 * Webhook URLs carry their secret in the path or query, so no log line may
 * contain one in full (#1138).
 *
 * 1. A forced database error during subscribe/unsubscribe logs only the
 *    scheme and host (plus the redaction fingerprint).
 * 2. A source scan fails when any `logger.*(...)` call passes a
 *    `webhookUrl` / `webhook_url` field that is not wrapped in
 *    `redactWebhookUrl(...)`.
 */

import { jest } from "@jest/globals";
import Database from "better-sqlite3";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { initSchema, setDb, registerContract, closeDb } from "../src/indexer/db.js";

const mockLogger = {
  info: jest.fn<(...args: any[]) => void>(),
  warn: jest.fn<(...args: any[]) => void>(),
  error: jest.fn<(...args: any[]) => void>(),
  debug: jest.fn<(...args: any[]) => void>(),
};

jest.unstable_mockModule("../src/utils/logger.js", () => ({
  default: mockLogger,
}));

const { dispatchSubscribe, dispatchUnsubscribe } = await import(
  "../src/utils/webhook_dispatcher.js"
);

const CONTRACT_A = "CARZQMYKDGA4TTIE2XBDJ42EX27VYLLJGGG4WGUIXXWIVHPDTX3UCLJA";
const SECRET_PATH = "/services/T000/B000/s3cr3t-path-token";
const SECRET_QUERY = "token=s3cr3t-query-token";
const SECRET_URL = `https://hooks.example.com${SECRET_PATH}?${SECRET_QUERY}`;

describe("webhook URL redaction on dispatcher failures (#1138)", () => {
  let testDb: Database.Database;

  beforeEach(() => {
    testDb = new Database(":memory:");
    setDb(testDb);
    initSchema();
    registerContract(CONTRACT_A, "test contract");
    jest.clearAllMocks();
    // Every subscription read/write now fails, like a SQLITE_BUSY burst.
    testDb.exec("DROP TABLE webhook_subscriptions");
  });

  afterEach(() => {
    testDb.close();
    closeDb();
  });

  function loggedText(): string {
    return JSON.stringify(
      [mockLogger.info, mockLogger.warn, mockLogger.error, mockLogger.debug].flatMap(
        (fn) => fn.mock.calls
      )
    );
  }

  it("subscribe failure logs scheme and host only", () => {
    const result = dispatchSubscribe(
      { contract_id: CONTRACT_A, webhook_url: SECRET_URL, event_types: "*" },
      "req-1"
    );
    expect(result.ok).toBe(false);

    const failure = mockLogger.error.mock.calls.find(
      ([message]) => message === "webhook_dispatcher subscribe failed"
    );
    expect(failure).toBeDefined();
    const fields = failure![1] as { webhookUrl: string };
    expect(fields.webhookUrl.startsWith("https://hooks.example.com/")).toBe(true);

    const text = loggedText();
    expect(text).not.toContain("s3cr3t-path-token");
    expect(text).not.toContain("s3cr3t-query-token");
  });

  it("unsubscribe failure logs scheme and host only", () => {
    const result = dispatchUnsubscribe(
      { contract_id: CONTRACT_A, webhook_url: SECRET_URL },
      "req-2"
    );
    expect(result.ok).toBe(false);

    expect(
      mockLogger.error.mock.calls.some(
        ([message]) => message === "webhook_dispatcher unsubscribe failed"
      )
    ).toBe(true);
    const text = loggedText();
    expect(text).not.toContain("s3cr3t-path-token");
    expect(text).not.toContain("s3cr3t-query-token");
  });
});

/** All .ts files under src/. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

/** The argument text of every `logger.<level>(...)` call in `src`. */
function loggerCalls(src: string): string[] {
  const calls: string[] = [];
  const re = /\blogger\.(?:trace|debug|info|warn|error|fatal|log)\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(src)) !== null) {
    let depth = 1;
    let i = match.index + match[0].length;
    for (; i < src.length && depth > 0; i++) {
      if (src[i] === "(") depth++;
      else if (src[i] === ")") depth--;
    }
    calls.push(src.slice(match.index + match[0].length, i - 1));
  }
  return calls;
}

/**
 * A `webhookUrl` / `webhook_url` property in a logger call, in either the
 * `key: value` or the shorthand `key,` form, whose value is not
 * `redactWebhookUrl(...)`.
 */
function rawWebhookUrlFields(args: string): string[] {
  const offenders: string[] = [];
  const re = /\b(webhookUrl|webhook_url)\b\s*(:\s*([^,\n}]+)|(?=\s*[,}\n]))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(args)) !== null) {
    const value = match[3]?.trim();
    if (value === undefined || !value.startsWith("redactWebhookUrl(")) {
      offenders.push(match[0].trim());
    }
  }
  return offenders;
}

describe("logger calls never receive a raw webhook URL (#1138)", () => {
  it("the scanner flags raw fields and accepts redacted ones", () => {
    expect(rawWebhookUrlFields("{ webhookUrl: input.webhook_url, error }")).toHaveLength(1);
    expect(rawWebhookUrlFields("{\n  webhookUrl,\n  eventId }")).toHaveLength(1);
    expect(rawWebhookUrlFields("{ webhook_url: row.webhook_url }")).toHaveLength(1);
    expect(
      rawWebhookUrlFields("{ webhookUrl: redactWebhookUrl(sub.webhook_url), id }")
    ).toHaveLength(0);
  });

  it("no logger call in src/ logs webhookUrl or webhook_url unredacted", () => {
    const root = join(process.cwd(), "src");
    const offenders: string[] = [];
    for (const file of sourceFiles(root)) {
      for (const call of loggerCalls(readFileSync(file, "utf8"))) {
        for (const field of rawWebhookUrlFields(call)) {
          offenders.push(`${relative(process.cwd(), file)}: ${field}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
