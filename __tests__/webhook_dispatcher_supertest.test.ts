/**
 * Supertest integration coverage for webhook_dispatcher routes (#521).
 * Suites assert HTTP behavior and exit without leaving open sockets/handles.
 */

import { jest } from "@jest/globals";
import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import {
  initSchema,
  setDb,
  addSubscription,
  registerContract,
  closeDb,
} from "../src/indexer/db.js";

const mockLogger = {
  info: jest.fn<(...args: any[]) => void>(),
  warn: jest.fn<(...args: any[]) => void>(),
  error: jest.fn<(...args: any[]) => void>(),
  debug: jest.fn<(...args: any[]) => void>(),
};

jest.unstable_mockModule("../src/utils/logger.js", () => ({
  default: mockLogger,
}));

const { default: router } = await import("../src/routes/webhooks.js");

const CONTRACT_A =
  "CARZQMYKDGA4TTIE2XBDJ42EX27VYLLJGGG4WGUIXXWIVHPDTX3UCLJA";

const ADMIN_KEY = "webhook-supertest-admin-key";
const originalAdminKey = process.env.ADMIN_API_KEY;

let testDb: Database.Database;
let app: express.Express;

function buildApp(): express.Express {
  const instance = express();
  instance.use(express.json());
  // #604: both mutation routes require the admin credential. This suite's
  // subject is dispatcher validation, so attach the key centrally; the 401
  // paths are covered in webhook-subscribe-auth.test.ts.
  instance.use((req, _res, next) => {
    req.headers["x-api-key"] = ADMIN_KEY;
    next();
  });
  instance.use("/api/webhooks", router);
  return instance;
}

beforeAll(() => {
  testDb = new Database(":memory:");
  setDb(testDb);
  initSchema();
  app = buildApp();
});

afterAll(() => {
  testDb.close();
  closeDb();
});

beforeEach(() => {
  process.env.ADMIN_API_KEY = ADMIN_KEY;
  testDb.exec("DELETE FROM webhook_subscriptions");
  jest.clearAllMocks();
  // Subscribe requires the contract to be indexed (monitored + active).
  registerContract(CONTRACT_A, "test contract");
});

afterEach(() => {
  if (originalAdminKey === undefined) delete process.env.ADMIN_API_KEY;
  else process.env.ADMIN_API_KEY = originalAdminKey;
});

describe("webhook_dispatcher supertest validations (#521)", () => {
  const VALID_BODY = {
    contract_id: CONTRACT_A,
    webhook_url: "https://example.com/hook",
    event_types: ["approve", "fund"],
  };

  it("POST /api/webhooks/subscribe returns 200 with subscription + traceId", async () => {
    const res = await request(app)
      .post("/api/webhooks/subscribe")
      .send(VALID_BODY)
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.data.subscription.contract_id).toBe(VALID_BODY.contract_id);
    expect(res.body.data.subscription.webhook_url).toBe(VALID_BODY.webhook_url);
    expect(typeof res.body.data.traceId).toBe("string");
    expect(res.body.data.traceId.length).toBeGreaterThan(0);
  });

  it("POST /api/webhooks/subscribe returns 400 when contract_id is missing", async () => {
    const res = await request(app)
      .post("/api/webhooks/subscribe")
      .send({ webhook_url: "https://example.com/hook" })
      .expect(400);

    expect(res.body).toEqual({
      success: false,
      error: "contract_id and webhook_url are required",
    });
  });

  it("POST /api/webhooks/subscribe returns 400 when webhook_url is missing", async () => {
    const res = await request(app)
      .post("/api/webhooks/subscribe")
      .send({ contract_id: CONTRACT_A })
      .expect(400);

    expect(res.body.success).toBe(false);
  });

  it("POST /api/webhooks/subscribe returns 400 for non-array event_types", async () => {
    const res = await request(app)
      .post("/api/webhooks/subscribe")
      .send({ ...VALID_BODY, event_types: "fund" })
      .expect(400);

    expect(res.body.success).toBe(false);
    expect(res.body.error).toMatch(/event_types/i);
  });

  it("POST /api/webhooks/subscribe accepts '*' event_types", async () => {
    const res = await request(app)
      .post("/api/webhooks/subscribe")
      .send({ ...VALID_BODY, event_types: "*" })
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(typeof res.body.data.traceId).toBe("string");
  });

  it.each([
    [[1], /only strings/i],
    [[], /non-empty/i],
    [["approved"], /unknown event_types: approved/i],
    [["toolongname"], /between 1 and 9 characters/i],
    [["fund", "fund"], /duplicates/i],
  ])("rejects invalid event_types %j with an explanation", async (eventTypes, error) => {
    const res = await request(app)
      .post("/api/webhooks/subscribe")
      .send({ ...VALID_BODY, event_types: eventTypes })
      .expect(400);

    expect(res.body.success).toBe(false);
    expect(res.body.error).toMatch(error);
  });

  it("POST /api/webhooks/unsubscribe returns 200 for an existing subscription", async () => {
    addSubscription(CONTRACT_A, "https://example.com/hook", ["fund"]);

    const res = await request(app)
      .post("/api/webhooks/unsubscribe")
      .send({
        contract_id: CONTRACT_A,
        webhook_url: "https://example.com/hook",
      })
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.data.message).toBe("Unsubscribed successfully");
    expect(typeof res.body.data.traceId).toBe("string");
  });

  it("POST /api/webhooks/unsubscribe returns 404 when subscription is missing", async () => {
    const res = await request(app)
      .post("/api/webhooks/unsubscribe")
      .send({
        contract_id: "CBQWCYLBMFQWCYLBMFQWCYLBMFQWCYLBMFQWCYLBMFQWCYLBMFQWCV5G",
        webhook_url: "https://example.com/hook",
      })
      .expect(404);

    expect(res.body).toEqual({
      success: false,
      error: "Subscription not found",
    });
  });

  it("POST /api/webhooks/unsubscribe returns 400 when fields are missing", async () => {
    const res = await request(app)
      .post("/api/webhooks/unsubscribe")
      .send({ contract_id: CONTRACT_A })
      .expect(400);

    expect(res.body.success).toBe(false);
  });

  it("rejects non-string contract_id and webhook_url with 400 and no error-level log on both subscribe and unsubscribe (#1139)", async () => {
    const malformedBodies = [
      { contract_id: {}, webhook_url: 123 },
      { contract_id: CONTRACT_A, webhook_url: 123 },
      { contract_id: {}, webhook_url: "https://example.com/hook" },
    ];

    for (const body of malformedBodies) {
      const subRes = await request(app)
        .post("/api/webhooks/subscribe")
        .send(body)
        .expect(400);
      expect(subRes.body).toEqual({
        success: false,
        error: "contract_id and webhook_url must be strings",
      });

      const unsubRes = await request(app)
        .post("/api/webhooks/unsubscribe")
        .send(body)
        .expect(400);
      expect(unsubRes.body).toEqual({
        success: false,
        error: "contract_id and webhook_url must be strings",
      });
    }

    const badContractRes = await request(app)
      .post("/api/webhooks/unsubscribe")
      .send({ contract_id: "not-a-contract-id", webhook_url: "https://example.com/hook" })
      .expect(400);
    expect(badContractRes.body).toEqual({
      success: false,
      error: "Invalid contract_id",
    });

    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it("completes the suite without leaving dangling network sockets", async () => {
    // Exercise both routes back-to-back; open handles would surface as
    // Jest "worker process failed to exit" warnings / socket leak failures.
    await request(app).post("/api/webhooks/subscribe").send(VALID_BODY).expect(200);
    await request(app)
      .post("/api/webhooks/unsubscribe")
      .send({
        contract_id: VALID_BODY.contract_id,
        webhook_url: VALID_BODY.webhook_url,
      })
      .expect(200);

    expect(mockLogger.debug).toHaveBeenCalled();
  });
});
