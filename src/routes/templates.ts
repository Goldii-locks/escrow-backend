import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "crypto";
import { z } from "zod";
import { sendError, sendSuccess } from "../utils/api-response.js";

const router = Router();

const milestoneSchema = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(1000).optional().default(""),
  percentage: z.number().positive().max(100),
});

const createTemplateSchema = z.object({
  walletAddress: z.string().trim().min(10).max(128),
  name: z.string().trim().min(1).max(120),
  milestones: z.array(milestoneSchema).min(1).max(20),
});

interface MilestoneTemplate {
  id: string;
  walletAddress: string;
  name: string;
  milestones: Array<{ title: string; description: string; percentage: number }>;
  createdAt: string;
}

const templatesByWallet = new Map<string, MilestoneTemplate[]>();

router.get("/", (req: Request, res: Response) => {
  const wallet = typeof req.query.wallet === "string" ? req.query.wallet.trim() : "";
  if (!wallet) {
    return sendError(res, 400, "wallet query parameter is required");
  }
  const list = templatesByWallet.get(wallet) ?? [];
  sendSuccess(res, { templates: list });
});

router.post("/", (req: Request, res: Response) => {
  const parsed = createTemplateSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, parsed.error.issues[0]?.message ?? "Invalid template payload");
  }

  const totalPct = parsed.data.milestones.reduce((sum, m) => sum + m.percentage, 0);
  if (Math.abs(totalPct - 100) > 0.01) {
    return sendError(res, 400, "Milestone percentages must sum to 100");
  }

  const created: MilestoneTemplate = {
    id: randomUUID(),
    walletAddress: parsed.data.walletAddress,
    name: parsed.data.name,
    milestones: parsed.data.milestones,
    createdAt: new Date().toISOString(),
  };

  const existing = templatesByWallet.get(created.walletAddress) ?? [];
  templatesByWallet.set(created.walletAddress, [...existing, created]);
  sendSuccess(res, created, { status: 201 });
});

router.delete("/:id", (req: Request, res: Response) => {
  const wallet = typeof req.query.wallet === "string" ? req.query.wallet.trim() : "";
  if (!wallet) {
    return sendError(res, 400, "wallet query parameter is required");
  }
  const id = typeof req.params.id === "string" ? req.params.id : "";
  const existing = templatesByWallet.get(wallet) ?? [];
  const next = existing.filter((t) => t.id !== id);
  if (next.length === existing.length) {
    return sendError(res, 404, "Template not found");
  }
  templatesByWallet.set(wallet, next);
  sendSuccess(res, { deleted: true, id });
});

export default router;
