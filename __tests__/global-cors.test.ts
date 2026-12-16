import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import request from "supertest";
import express from "express";
import { globalCors } from "../src/middleware/global-cors.js";
import { getAllowedOrigins } from "../src/middleware/job-contract-security.js";
import webhookRoutes from "../src/routes/webhooks.js";

const ALLOWED = "https://milestonepay.app";
const DISALLOWED = "https://evil.example";

function buildApp() {
  const app = express();
  app.use(globalCors());
  app.use(express.json());
  app.use("/api/webhooks", webhookRoutes);
  return app;
}

describe("global CORS allowlist (#601)", () => {
  const original = process.env.ALLOWED_ORIGINS;

  beforeEach(() => {
    process.env.ALLOWED_ORIGINS = `${ALLOWED},http://localhost:3000`;
  });

  afterAll(() => {
    if (original === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = original;
  });

  it("does not send Access-Control-Allow-Origin to a disallowed origin on /api/webhooks/subscribe", async () => {
    const app = buildApp();

    const post = await request(app)
      .post("/api/webhooks/subscribe")
      .set("Origin", DISALLOWED)
      .send({});
    expect(post.headers["access-control-allow-origin"]).toBeUndefined();

    const preflight = await request(app)
      .options("/api/webhooks/subscribe")
      .set("Origin", DISALLOWED)
      .set("Access-Control-Request-Method", "POST");
    expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it.each([
    ["GET", "/api/jobs/CARZQMYKDGA4TTIE2XBDJ42EX27VYLLJGGG4WGUIXXWIVHPDTX3UCLJA"],
    ["GET", "/api/jobs/by-wallet/GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX"],
    ["POST", "/api/jobs/build-tx"],
    ["POST", "/api/jobs/submit"],
    ["POST", "/api/v1/jobs/build-tx"],
    ["POST", "/api/webhooks/subscribe"],
  ])("allows a preflight from the frontend origin for %s %s", async (method, path) => {
    const res = await request(buildApp())
      .options(path)
      .set("Origin", ALLOWED)
      .set("Access-Control-Request-Method", method)
      .set("Access-Control-Request-Headers", "content-type,x-api-key");

    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe(ALLOWED);
    expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  it("no source file mounts a bare cors() with no options", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const file = join(dir, name);
        if (statSync(file).isDirectory()) walk(file);
        else if (file.endsWith(".ts") && /\bcors\(\s*\)/.test(readFileSync(file, "utf8"))) {
          offenders.push(file);
        }
      }
    };
    walk(join(process.cwd(), "src"));

    expect(offenders).toEqual([]);
  });
});

describe("global CORS exposed headers (#936)", () => {
  const original = process.env.ALLOWED_ORIGINS;
  beforeEach(() => {
    process.env.ALLOWED_ORIGINS = ALLOWED;
  });
  afterAll(() => {
    if (original === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = original;
  });

  it("exposes X-Request-Id and the rate-limit headers to an allowed origin", async () => {
    const res = await request(buildApp())
      .post("/api/webhooks/subscribe")
      .set("Origin", ALLOWED)
      .send({});
    const exposed = String(res.headers["access-control-expose-headers"]);
    for (const h of [
      "X-Request-Id",
      "RateLimit-Limit",
      "RateLimit-Remaining",
      "RateLimit-Reset",
      "Retry-After",
    ]) {
      expect(exposed).toContain(h);
    }
  });

  it("returns the same preflight header set on every route", async () => {
    const paths = [
      "/api/jobs/by-wallet/GAODBHVR63Z56MVQRBEJSYM2H5423LJ4WAPUUBOFG4JYY72S6ROKVZRX",
      "/api/jobs/submit",
      "/api/jobs/build-tx",
      "/api/webhooks/subscribe",
    ];
    const sets = [];
    for (const path of paths) {
      const res = await request(buildApp())
        .options(path)
        .set("Origin", ALLOWED)
        .set("Access-Control-Request-Method", "POST");
      sets.push([
        res.status,
        res.headers["access-control-allow-methods"],
        res.headers["access-control-allow-headers"],
        res.headers["access-control-expose-headers"],
      ]);
    }
    for (const s of sets) expect(s).toEqual(sets[0]);
  });
});

describe("global CORS origin normalisation (#1052)", () => {
  const original = process.env.ALLOWED_ORIGINS;
  const ORIGIN = "https://app.milesto.io";

  afterAll(() => {
    if (original === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = original;
  });

  it.each([
    ["trailing slash", "https://app.milesto.io/"],
    ["mixed case host", "https://App.Milesto.io"],
    ["bare origin", "https://app.milesto.io"],
  ])("allows %s entry to match Origin: %s", async (_label, entry) => {
    process.env.ALLOWED_ORIGINS = entry;

    const res = await request(buildApp())
      .post("/api/webhooks/subscribe")
      .set("Origin", ORIGIN)
      .send({});
    expect(res.headers["access-control-allow-origin"]).toBe(ORIGIN);

    const preflight = await request(buildApp())
      .options("/api/webhooks/subscribe")
      .set("Origin", ORIGIN)
      .set("Access-Control-Request-Method", "POST");
    expect(preflight.headers["access-control-allow-origin"]).toBe(ORIGIN);
  });

  it("throws an error naming ALLOWED_ORIGINS when an entry does not parse", () => {
    process.env.ALLOWED_ORIGINS = "not a url";
    expect(() => getAllowedOrigins()).toThrow(/ALLOWED_ORIGINS/);
  });

  it("throws an error naming ALLOWED_ORIGINS when an entry has a non-root path", () => {
    process.env.ALLOWED_ORIGINS = "https://app.milesto.io/some/path";
    expect(() => getAllowedOrigins()).toThrow(/ALLOWED_ORIGINS/);
  });
});
