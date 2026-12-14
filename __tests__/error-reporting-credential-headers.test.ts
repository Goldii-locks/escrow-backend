import express from "express";
import request from "supertest";
import {
  captureError,
  initErrorReporting,
  resetErrorReporting,
  type SentryEvent,
} from "../src/utils/error-reporting.js";
import { globalErrorHandler } from "../src/middleware/error-handler.js";

// #1058: credentials sent as Authorization or Cookie must never reach the
// error service.
describe("error reporting redacts Authorization and Cookie (#1058)", () => {
  const seen: SentryEvent[] = [];

  beforeEach(() => {
    seen.length = 0;
    initErrorReporting("https://public@example.com/1", (event) => {
      seen.push(event);
    });
  });

  afterEach(() => {
    resetErrorReporting();
  });

  it("redacts every credential header, whatever its case", () => {
    captureError(new Error("boom"), {
      headers: {
        Authorization: "Bearer secret-bearer",
        "proxy-authorization": "Basic secret-proxy",
        cookie: "sid=secret-cookie",
        "Set-Cookie": ["sid=secret-set-cookie"],
        "user-agent": "jest",
      },
    });

    expect(seen).toHaveLength(1);
    expect(seen[0].request?.headers).toEqual({
      Authorization: "[redacted]",
      "proxy-authorization": "[redacted]",
      cookie: "[redacted]",
      "Set-Cookie": "[redacted]",
      "user-agent": "jest",
    });
    expect(JSON.stringify(seen[0])).not.toContain("secret");
  });

  it("does not send the Bearer key or the cookie when a route throws", async () => {
    const app = express();
    app.get("/boom", () => {
      throw new Error("route failed");
    });
    app.use(globalErrorHandler);

    const res = await request(app)
      .get("/boom")
      .set("Authorization", "Bearer secret-api-key")
      .set("Cookie", "sid=secret-session");

    expect(res.status).toBe(500);
    expect(seen).toHaveLength(1);
    const serialised = JSON.stringify(seen[0]);
    expect(serialised).not.toContain("secret");
    expect(seen[0].request?.headers).toMatchObject({
      authorization: "[redacted]",
      cookie: "[redacted]",
    });
  });
});
