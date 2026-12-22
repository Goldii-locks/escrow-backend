import express from "express";
import request from "supertest";
import evidenceRoutes from "../src/routes/evidence.js";

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/evidence", evidenceRoutes);
  return app;
}

import { TEST_API_KEY } from "./helpers/api-key-helper.js";

describe("Content-addressed evidence endpoints /api/evidence", () => {
  it("stores and retrieves evidence by its SHA-256 digest", async () => {
    const app = buildApp();
    const postRes = await request(app)
      .post("/api/evidence")
      .set("x-api-key", TEST_API_KEY)
      .send({ content: "milestone deliverable v1", contentType: "text/plain" });

    expect(postRes.status).toBe(201);
    const digest = postRes.body.data.sha256 as string;
    expect(digest).toMatch(/^[a-f0-9]{64}$/);

    const getRes = await request(app).get(`/api/evidence/${digest}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.content).toBe("milestone deliverable v1");
  });

  it("requires an API key to store evidence", async () => {
    const res = await request(buildApp())
      .post("/api/evidence")
      .send({ content: "x" });
    expect(res.status).toBe(401);
  });

  it("rejects malformed SHA-256 digests", async () => {
    const res = await request(buildApp()).get("/api/evidence/not-a-hash");
    expect(res.status).toBe(400);
  });
});
