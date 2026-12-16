import { jest } from "@jest/globals";
import request from "supertest";
import express from "express";

const mockLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
};

jest.unstable_mockModule("../src/utils/logger.js", () => ({ default: mockLogger }));

const { default: clientErrorRoutes, resetClientErrorRateLimitBuckets } = await import(
  "../src/routes/client-errors.js"
);
const { globalCors } = await import("../src/middleware/global-cors.js");
const { createApp } = await import("../src/app.js");

function buildApp() {
  const app = express();
  app.use(globalCors());
  app.use("/api/client-errors", clientErrorRoutes);
  return app;
}

describe("POST /api/client-errors (#917)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetClientErrorRateLimitBuckets();
  });

  it("accepts a valid error report and returns 204", async () => {
    const app = buildApp();
    const payload = {
      source: "api",
      message: "Network timeout fetching jobs",
      route: "/dashboard/jobs",
      status: 504,
      requestId: "req-123456",
    };

    const res = await request(app)
      .post("/api/client-errors")
      .send(payload)
      .expect(204);

    expect(res.text).toBe("");
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Client error reported",
      expect.objectContaining({
        clientError: true,
        source: "api",
        message: "Network timeout fetching jobs",
        route: "/dashboard/jobs",
        status: 504,
        requestId: "req-123456",
      }),
    );
  });

  it("accepts minimal report with only source and message and returns 204", async () => {
    const app = buildApp();
    const payload = {
      source: "unhandled",
      message: "Uncaught ReferenceError: x is not defined",
    };

    await request(app)
      .post("/api/client-errors")
      .send(payload)
      .expect(204);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Client error reported",
      expect.objectContaining({
        clientError: true,
        source: "unhandled",
        message: "Uncaught ReferenceError: x is not defined",
      }),
    );
  });

  it("rejects a 5 KB body with HTTP 413", async () => {
    const body = JSON.stringify({ source: "render", message: "x".repeat(5 * 1024) });

    const res = await request(buildApp())
      .post("/api/client-errors")
      .set("Content-Type", "application/json")
      .send(body)
      .expect(413);

    expect(res.body).toEqual({ success: false, error: "Payload too large" });
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it.each(["/api/client-errors", "/api/v1/client-errors"])(
    "applies its own 4 KB limit at %s in the full app",
    async (path) => {
      // Well under the app-wide JSON limit, so only the route's parser rejects it.
      const res = await request(createApp())
        .post(path)
        .set("Content-Type", "application/json")
        .send(JSON.stringify({ source: "render", message: "x".repeat(5 * 1024) }))
        .expect(413);

      expect(res.body).toEqual({ success: false, error: "Payload too large" });
    },
  );

  it.each(["text/plain", "application/x-www-form-urlencoded", "application/xml"])(
    "rejects content type %s with HTTP 415",
    async (contentType) => {
      const res = await request(buildApp())
        .post("/api/client-errors")
        .set("Content-Type", contentType)
        .send(JSON.stringify({ source: "api", message: "Failure" }))
        .expect(415);

      expect(res.body).toEqual({ success: false, error: "Unsupported media type" });
      expect(mockLogger.warn).not.toHaveBeenCalled();
    },
  );

  it("forwards the parser's own 415 for an unsupported charset", async () => {
    const res = await request(buildApp())
      .post("/api/client-errors")
      .set("Content-Type", "application/json; charset=koi8-r")
      .send(JSON.stringify({ source: "api", message: "Failure" }))
      .expect(415);

    expect(res.body).toEqual({ success: false, error: "Unsupported media type" });
  });

  it("rejects malformed JSON with HTTP 400 and a fixed message", async () => {
    const res = await request(buildApp())
      .post("/api/client-errors")
      .set("Content-Type", "application/json")
      .send('{"source":"api",')
      .expect(400);

    expect(res.body).toEqual({ success: false, error: "Invalid request body" });
  });

  it("rejects a request without a body with HTTP 400", async () => {
    const res = await request(buildApp()).post("/api/client-errors").expect(400);

    expect(res.body.success).toBe(false);
  });

  it("rejects invalid source with HTTP 400", async () => {
    const app = buildApp();
    const res = await request(app)
      .post("/api/client-errors")
      .send({
        source: "invalid_source",
        message: "Something failed",
      })
      .expect(400);

    expect(res.body.success).toBe(false);
  });

  it("rejects route with query string with HTTP 400", async () => {
    const app = buildApp();
    const res = await request(app)
      .post("/api/client-errors")
      .send({
        source: "api",
        message: "Failure",
        route: "/jobs?id=123",
      })
      .expect(400);

    expect(res.body.success).toBe(false);
  });

  it("rejects invalid status (out of 100-599 range) with HTTP 400", async () => {
    const app = buildApp();
    const res = await request(app)
      .post("/api/client-errors")
      .send({
        source: "api",
        message: "Failure",
        status: 99,
      })
      .expect(400);

    expect(res.body.success).toBe(false);
  });

  it("rejects invalid requestId pattern with HTTP 400", async () => {
    const app = buildApp();
    const res = await request(app)
      .post("/api/client-errors")
      .send({
        source: "api",
        message: "Failure",
        requestId: "invalid id with spaces!!",
      })
      .expect(400);

    expect(res.body.success).toBe(false);
  });

  it("enforces dedicated rate limiter and returns HTTP 429", async () => {
    const app = buildApp();
    const validBody = {
      source: "tx",
      message: "Transaction failed",
    };

    for (let i = 0; i < 30; i++) {
      await request(app)
        .post("/api/client-errors")
        .send(validBody)
        .expect(204);
    }

    const limited = await request(app)
      .post("/api/client-errors")
      .send(validBody)
      .expect(429);

    expect(limited.body).toEqual({
      success: false,
      error: "Too many requests, please try again later",
    });
  });

  it("allows frontend origin via globalCors", async () => {
    const app = buildApp();
    const res = await request(app)
      .post("/api/client-errors")
      .set("Origin", "http://localhost:3000")
      .send({
        source: "render",
        message: "Render crash",
      })
      .expect(204);

    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
  });
});
