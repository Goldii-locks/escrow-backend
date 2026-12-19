import express from "express";
import request from "supertest";
import Database from "better-sqlite3";
import metricsRoutes from "../src/routes/metrics.js";
import { setDb, runMigrations, setLastIndexedLedger, insertEvent } from "../src/indexer/db.js";
import { resetIndexerMetricsCollectorState } from "../src/indexer/indexer_metrics_collector.js";

describe("GET /metrics Prometheus endpoint", () => {
  let db: Database.Database;

  beforeAll(() => {
    db = new Database(":memory:");
    setDb(db);
    runMigrations();
  });

  afterAll(() => {
    db.close();
  });

  beforeEach(() => {
    resetIndexerMetricsCollectorState();
  });

  it("serves indexer gauges in Prometheus text format", async () => {
    setLastIndexedLedger(4200);
    insertEvent("C1", "job_created", 4200, 1700000000, JSON.stringify({}));

    const app = express();
    app.use("/metrics", metricsRoutes);

    const res = await request(app).get("/metrics");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.text).toContain("escrow_indexer_last_ledger 4200");
    expect(res.text).toContain("escrow_indexer_events_total 1");
  });
});
