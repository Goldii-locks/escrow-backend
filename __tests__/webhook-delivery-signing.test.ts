import { jest } from "@jest/globals";
import Database from "better-sqlite3";
import express from "express";
import http from "http";
import type { AddressInfo } from "net";
import request from "supertest";
import {
  addSubscription,
  getAdminAuditLogs,
  insertEvent,
  registerContract,
  runMigrations,
  setDb,
} from "../src/indexer/db.js";
import { deliverWebhooks } from "../src/indexer/webhook-delivery.js";
import logger from "../src/utils/logger.js";
import { verifySignedRequest } from "../src/utils/webhook_signature_verifier.js";
import { TEST_API_KEY } from "./helpers/api-key-helper.js";

/**
 * #1140: event deliveries carry an HMAC signature the receiver can verify
 * with the subscription's secret, and the secret is shown only once.
 */

jest.setTimeout(30_000);

process.env.ADMIN_API_KEY = "signing-test-admin-key";

jest.unstable_mockModule("../src/indexer/poller.js", () => ({
  getActiveServer: jest.fn(),
  getConsecutiveFailures: jest.fn(() => 0),
  getLastSuccessfulPollAt: jest.fn(() => Date.now()),
  getCurrentPollIntervalMs: jest.fn(() => 15000),
  getLatestLedgerSequence: jest.fn(async () => 1),
  fetchHistoricalEvents: jest.fn(),
  validateHistoricalRange: jest.fn(),
}));

const CONTRACT = "CARZQMYKDGA4TTIE2XBDJ42EX27VYLLJGGG4WGUIXXWIVHPDTX3UCLJA";
const ADMIN = "signing-test-admin-key";

type Received = { body: string; headers: http.IncomingHttpHeaders };

let db: Database.Database;
let app: express.Express;
let server: http.Server;
let hookUrl: string;
let received: Received[];
let logged: string[];
const logSpies: Array<{ mockRestore: () => void }> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      received.push({ body, headers: req.headers });
      res.end("ok");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  hookUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;

  const { default: webhooksRouter } = await import("../src/routes/webhooks.js");
  const { default: adminRouter } = await import("../src/routes/admin.js");
  app = express();
  app.use(express.json());
  app.use("/api/webhooks", webhooksRouter);
  app.use("/api/admin", adminRouter);
});

afterAll(async () => {
  delete process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  db = new Database(":memory:");
  setDb(db);
  runMigrations();
  registerContract(CONTRACT, "signing test");
  received = [];
  logged = [];
  process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS = "1";
  for (const level of ["error", "warn", "info", "debug"] as const) {
    logSpies.push(
      jest.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
        logged.push(JSON.stringify(args));
        return logger;
      }) as never),
    );
  }
});

afterEach(() => {
  while (logSpies.length) logSpies.pop()?.mockRestore();
  db.close();
});

// Subscribe-time validation rejects loopback literals, so the route tests use
// a public URL and the delivery tests store the loopback subscription
// directly and obtain its secret through the admin rotate endpoint.
async function subscribe(url = "https://hooks.example.com/in") {
  return request(app)
    .post("/api/webhooks/subscribe")
    .set("x-api-key", ADMIN)
    .send({ contract_id: CONTRACT, webhook_url: url, event_types: ["*"] });
}

async function localSubscriptionSecret(): Promise<{ id: number; secret: string }> {
  const { id } = addSubscription(CONTRACT, hookUrl, ["*"]);
  const res = await request(app)
    .post(`/api/admin/webhook-subscriptions/${id}/rotate-secret`)
    .set("x-api-key", ADMIN);
  expect(res.status).toBe(200);
  return { id, secret: res.body.data?.signing_secret ?? res.body.signing_secret };
}

async function deliverOneEvent(ledger: number) {
  insertEvent(CONTRACT, "fund", ledger, 1_000 + ledger, JSON.stringify({ client: "GCLIENT" }));
  await deliverWebhooks(ledger, ledger);
}

describe("signed webhook deliveries (#1140)", () => {
  it("returns the signing secret once, on the subscribe that creates it", async () => {
    const first = await subscribe();
    expect(first.status).toBe(200);
    const secret = first.body.data?.signing_secret ?? first.body.signing_secret;
    expect(typeof secret).toBe("string");
    expect(secret).toMatch(/^[0-9a-f]{64}$/);

    const again = await subscribe();
    expect(again.status).toBe(200);
    expect(JSON.stringify(again.body)).not.toContain(secret);
  });

  it("signs the exact body it sends, and verification rejects a changed byte", async () => {
    const { secret } = await localSubscriptionSecret();

    await deliverOneEvent(100);

    expect(received).toHaveLength(1);
    const { body, headers } = received[0];
    expect(headers["x-webhook-signature"]).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(headers["x-webhook-timestamp"]).toMatch(/^\d+$/);

    expect(verifySignedRequest(body, headers, secret)).toMatchObject({ ok: true });

    const flipped = body.replace("GCLIENT", "GCLIENU");
    expect(flipped).not.toBe(body);
    expect(verifySignedRequest(flipped, headers, secret)).toMatchObject({
      ok: false,
      code: "WEBHOOK_SIGNATURE_MISMATCH",
    });
    expect(verifySignedRequest(body, headers, "x".repeat(64))).toMatchObject({ ok: false });
  });

  it("never exposes the secret in listings, logs or the audit log", async () => {
    const res = await subscribe();
    const secret: string = res.body.data?.signing_secret ?? res.body.signing_secret;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    const local = await localSubscriptionSecret();
    await deliverOneEvent(101);
    expect(received).toHaveLength(1);

    const publicList = await request(app)
      .get(`/api/webhooks/subscriptions?contract_id=${CONTRACT}`)
      .set("x-api-key", TEST_API_KEY);
    expect(publicList.status).toBe(200);
    const adminList = await request(app)
      .get("/api/admin/webhook-subscriptions")
      .set("x-api-key", ADMIN);
    expect(adminList.status).toBe(200);

    for (const s of [secret, local.secret]) {
      expect(JSON.stringify(publicList.body)).not.toContain(s);
      expect(JSON.stringify(adminList.body)).not.toContain(s);
      expect(logged.join("\n")).not.toContain(s);
      expect(JSON.stringify(getAdminAuditLogs({ limit: 100 }))).not.toContain(s);
    }
  });

  it("rotates the secret: later deliveries verify with the new one only", async () => {
    const { id, secret: oldSecret } = await localSubscriptionSecret();

    const rotated = await request(app)
      .post(`/api/admin/webhook-subscriptions/${id}/rotate-secret`)
      .set("x-api-key", ADMIN);
    expect(rotated.status).toBe(200);
    const newSecret: string = rotated.body.data?.signing_secret ?? rotated.body.signing_secret;
    expect(newSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(newSecret).not.toBe(oldSecret);

    await deliverOneEvent(102);
    const { body, headers } = received[0];
    expect(verifySignedRequest(body, headers, newSecret)).toMatchObject({ ok: true });
    expect(verifySignedRequest(body, headers, oldSecret)).toMatchObject({ ok: false });
    expect(logged.join("\n")).not.toContain(newSecret);
    expect(JSON.stringify(getAdminAuditLogs({ limit: 100 }))).not.toContain(newSecret);

    const missing = await request(app)
      .post("/api/admin/webhook-subscriptions/999999/rotate-secret")
      .set("x-api-key", ADMIN);
    expect(missing.status).toBe(404);
  });

  it("gives subscriptions that existed before the migration a secret", () => {
    const legacy = new Database(":memory:");
    setDb(legacy);
    runMigrations();
    legacy.exec("DELETE FROM schema_migrations WHERE version = 27");
    legacy.exec("DROP TABLE webhook_signing_secrets");
    const sub = addSubscription(CONTRACT, "https://legacy.example/hook", ["*"]);

    runMigrations();

    const row = legacy
      .prepare("SELECT secret FROM webhook_signing_secrets WHERE subscription_id = ?")
      .get(sub.id) as { secret: string } | undefined;
    expect(row?.secret).toMatch(/^[0-9a-f]{64}$/);
    legacy.close();
    setDb(db);
  });
});
