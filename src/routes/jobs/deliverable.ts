import express, { Router } from "express";
import type { Request, Response } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  jobContractRateLimit,
  jobContractSecurityHeaders,
  sendError,
  sendSuccess,
  validate,
  contractIdParamsSchema,
  logger,
  truncateForLog,
  buildSimulationTx,
  server,
  parseJobFromResult,
  type ParsedJob,
} from "./shared.js";
import { getCachedJobState } from "../../indexer/job-state-cache.js";
import { requireKnownContract } from "../../middleware/known-contract.js";
import { SimError, classifySimError } from "./errors.js";
import {
  saveDeliverable,
  getLatestDeliverable,
} from "../../indexer/db.js";

const router = Router();

const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5MB decoded
const ALLOWED_FILE_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "text/plain",
  "text/markdown",
  "application/json",
  "application/zip",
  "application/octet-stream",
]);

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/i, "hash must be a SHA-256 hex string");

const deliverableBodySchema = z.object({
  milestone_index: z.coerce.number().int().min(0),
  hash: hashSchema,
  link: z.string().url().max(2048).optional().nullable(),
  note: z.string().max(5000).optional().nullable(),
  fileBase64: z.string().max(Math.ceil((MAX_FILE_BYTES * 4) / 3) + 4).optional().nullable(),
  fileType: z.string().max(255).optional().nullable(),
  fileName: z.string().max(255).optional().nullable(),
});

const milestoneParamsSchema = contractIdParamsSchema.extend({
  milestoneIndex: z.coerce.number().int().min(0),
});

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function computeDeliverableHash(body: z.infer<typeof deliverableBodySchema>): string {
  if (body.fileBase64) {
    return sha256Hex(Buffer.from(body.fileBase64, "base64"));
  }
  return sha256Hex(Buffer.from(`${body.link ?? ""}\n${body.note ?? ""}`, "utf8"));
}

async function loadJob(contractId: string): Promise<ParsedJob | null> {
  const { value } = await getCachedJobState<ParsedJob>(contractId, async () => {
    const tx = buildSimulationTx(contractId, "get_job");
    const result = await server.simulateTransaction(tx);
    if ("error" in result) {
      const { status } = classifySimError(String(result.error));
      if (status === 404) return null;
      throw new SimError(500, "Internal server error");
    }
    return parseJobFromResult(result, contractId);
  });
  return value;
}

function isParty(job: ParsedJob, address: string): boolean {
  return [job.client, job.freelancer, job.arbiter]
    .filter((v): v is string => typeof v === "string")
    .includes(address);
}

router.post(
  "/:contractId/deliverable",
  jobContractSecurityHeaders,
  jobContractRateLimit,
  express.json({ limit: "7mb" }),
  validate(contractIdParamsSchema, "params", (req) =>
    logger.warn("Invalid contractId provided", { contractId: truncateForLog(req.params.contractId) }),
  ),
  requireKnownContract(),
  async (req: Request, res: Response) => {
    const contractId = req.params.contractId as string;
    const parsed = deliverableBodySchema.safeParse(req.body);
    if (!parsed.success) {
      sendError(res, 400, "Invalid deliverable payload");
      return;
    }
    const body = parsed.data;

    if (body.fileType && !ALLOWED_FILE_TYPES.has(body.fileType)) {
      sendError(res, 415, "Unsupported deliverable file type");
      return;
    }

    if (body.fileBase64) {
      const decoded = Buffer.from(body.fileBase64, "base64");
      if (decoded.length > MAX_FILE_BYTES) {
        sendError(res, 413, "Deliverable file is too large");
        return;
      }
      // Basic sanity: reject obviously non-base64 payloads.
      if (decoded.length === 0 && body.fileBase64.trim().length > 0) {
        sendError(res, 400, "Invalid fileBase64 payload");
        return;
      }
    }

    const expectedHash = computeDeliverableHash(body);
    if (expectedHash.toLowerCase() !== body.hash.toLowerCase()) {
      sendError(res, 400, "Deliverable hash does not match content");
      return;
    }

    const job = await loadJob(contractId);
    if (!job) {
      sendError(res, 404, "Job not found");
      return;
    }
    if (body.milestone_index >= job.milestones.length) {
      sendError(res, 400, "Invalid milestone index");
      return;
    }

    const stored = saveDeliverable({
      contractId,
      milestoneIndex: body.milestone_index,
      hash: body.hash.toLowerCase(),
      link: body.link ?? null,
      note: body.note ?? null,
      fileBase64: body.fileBase64 ?? null,
      fileType: body.fileType ?? null,
      fileName: body.fileName ?? null,
    });

    sendSuccess(res, {
      contract_id: stored.contract_id,
      milestone_index: stored.milestone_index,
      hash: stored.hash,
      link: stored.link,
      note: stored.note,
      fileType: stored.file_type,
      fileName: stored.file_name,
      created_at: stored.created_at,
      updated_at: stored.updated_at,
    }, { status: 201 });
  },
);

router.get(
  "/:contractId/deliverable/:milestoneIndex",
  jobContractSecurityHeaders,
  jobContractRateLimit,
  validate(milestoneParamsSchema, "params", (req) =>
    logger.warn("Invalid deliverable params", { contractId: truncateForLog(req.params.contractId) }),
  ),
  requireKnownContract(),
  async (req: Request, res: Response) => {
    const contractId = req.params.contractId as string;
    const milestoneIndex = Number(req.params.milestoneIndex);
    const address = typeof req.query.address === "string" ? req.query.address : "";

    if (!address) {
      sendError(res, 400, "address query parameter is required");
      return;
    }

    const job = await loadJob(contractId);
    if (!job) {
      sendError(res, 404, "Job not found");
      return;
    }
    if (milestoneIndex >= job.milestones.length) {
      sendError(res, 400, "Invalid milestone index");
      return;
    }
    if (!isParty(job, address)) {
      sendError(res, 403, "Forbidden");
      return;
    }

    const stored = getLatestDeliverable(contractId, milestoneIndex);
    if (!stored) {
      sendError(res, 404, "Deliverable not found");
      return;
    }

    sendSuccess(res, {
      contract_id: stored.contract_id,
      milestone_index: stored.milestone_index,
      hash: stored.hash,
      link: stored.link,
      note: stored.note,
      fileBase64: stored.file_base64,
      fileType: stored.file_type,
      fileName: stored.file_name,
      created_at: stored.created_at,
      updated_at: stored.updated_at,
    });
  },
);

export default router;
