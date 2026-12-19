import express from "express";
import request from "supertest";
import templateRoutes from "../src/routes/templates.js";

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/templates", templateRoutes);
  return app;
}

describe("Per-wallet milestone templates /api/templates", () => {
  const wallet = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

  it("creates, lists, and deletes a milestone template", async () => {
    const app = buildApp();
    const createRes = await request(app)
      .post("/api/templates")
      .send({
        walletAddress: wallet,
        name: "Two-phase delivery",
        milestones: [
          { title: "Design", percentage: 40 },
          { title: "Implementation", percentage: 60 },
        ],
      });

    expect(createRes.status).toBe(201);
    const id = createRes.body.data.id as string;

    const listRes = await request(app).get(`/api/templates?wallet=${wallet}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.templates).toHaveLength(1);

    const delRes = await request(app).delete(`/api/templates/${id}?wallet=${wallet}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body.data.deleted).toBe(true);
  });

  it("rejects templates whose percentages do not sum to 100", async () => {
    const res = await request(buildApp())
      .post("/api/templates")
      .send({
        walletAddress: wallet,
        name: "Invalid",
        milestones: [{ title: "Only one", percentage: 50 }],
      });
    expect(res.status).toBe(400);
  });
});
