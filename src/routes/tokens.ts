import { Router } from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import { strictLimiter } from "../middleware/rateLimiter.js";
import { setErrorContext } from "../middleware/error-handler.js";
import { validate } from "../middleware/validate.js";
import { contractIdSchema } from "../schemas/jobs.js";
import {
  resolveTokenMetadata,
  getTokenLabel,
  TokenMetadataError,
} from "../utils/token-metadata.js";
import { sendError, sendSuccess } from "../utils/api-response.js";

const tokenParamsSchema = z.object({ contractId: contractIdSchema });

const router = Router();

/**
 * GET /api/tokens/:contractId (#957).
 *
 * Exposes the already-cached SEP-41 resolver so clients can render amounts
 * without simulating `decimals()` / `symbol()` themselves. Deliberately
 * unauthenticated: token metadata is public contract state. The general API
 * limiter plus `strictLimiter` bound the RPC work done for anonymous callers.
 */
router.get(
  "/:contractId",
  strictLimiter,
  validate(tokenParamsSchema, "params"),
  async (req: Request, res: Response) => {
    const contractId = req.params.contractId as string;
    setErrorContext(res, { operation: "token-metadata", contractId });
    try {
      const metadata = await resolveTokenMetadata(contractId);
      res.setHeader("Cache-Control", "public, max-age=3600");
      sendSuccess(res, {
        contractId,
        symbol: metadata.symbol,
        name: metadata.name,
        decimals: metadata.decimals,
        label: getTokenLabel(metadata.symbol),
      });
    } catch (err: unknown) {
      if (!(err instanceof TokenMetadataError)) throw err;
      sendError(res, 404, "Token metadata not found for this contract");
    }
  },
);

export default router;
