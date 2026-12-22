import { createHash } from "crypto";
import { Router } from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import { sendError, sendSuccess } from "../utils/api-response.js";

const router = Router();
const SHA256_RE = /^[a-f0-9]{64}$/i;

const storeEvidenceSchema = z.object({
  content: z.string().min(1).max(65536),
  contentType: z.string().trim().min(1).max(120).optional().default("text/plain"),
});

interface StoredEvidence {
  sha256: string;
  content: string;
  contentType: string;
  storedAt: string;
}

const evidenceStore = new Map<string, StoredEvidence>();

router.post("/", (req: Request, res: Response) => {
  const parsed = storeEvidenceSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, parsed.error.issues[0]?.message ?? "Invalid evidence payload");
  }
  const sha256 = createHash("sha256").update(parsed.data.content, "utf8").digest("hex");
  const entry: StoredEvidence = {
    sha256,
    content: parsed.data.content,
    contentType: parsed.data.contentType,
    storedAt: new Date().toISOString(),
  };
  evidenceStore.set(sha256, entry);
  sendSuccess(res, { sha256, contentType: entry.contentType, storedAt: entry.storedAt }, { status: 201 });
});

router.get("/:sha256", (req: Request, res: Response) => {
  const raw = typeof req.params.sha256 === "string" ? req.params.sha256.trim().toLowerCase() : "";
  if (!SHA256_RE.test(raw)) {
    return sendError(res, 400, "Invalid SHA-256 digest");
  }
  const entry = evidenceStore.get(raw);
  if (!entry) {
    return sendError(res, 404, "Evidence not found");
  }
  sendSuccess(res, entry);
});

export default router;
