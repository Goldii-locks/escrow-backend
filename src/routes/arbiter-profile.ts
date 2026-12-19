import { Router } from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import {
  decodeArbiterDisputeCursor,
  getArbiterDisputes,
} from "../indexer/arbiter-disputes.js";
import { byWalletSecurityHeaders } from "../middleware/job-contract-security.js";
import { walletLookupLimiter } from "../middleware/rateLimiter.js";
import { setErrorContext } from "../middleware/error-handler.js";
import { validate, type RequestWithValidatedQuery } from "../middleware/validate.js";
import { stellarAddressSchema } from "../schemas/jobs.js";
import { sendSuccess } from "../utils/api-response.js";
import logger from "../utils/logger.js";
import {
  maskAddress,
  rejectedQueryLogMeta,
  truncateForLog,
} from "../utils/log-redaction.js";

const router = Router();

const arbiterProfileParamsSchema = z.object({
  address: stellarAddressSchema,
});

const arbiterProfileQuerySchema = z.object({
  limit: z
    .union([z.string(), z.number()])
    .optional()
    .default("20")
    .refine(
      (v) =>
        typeof v === "number"
          ? Number.isInteger(v) && v >= 1 && v <= 100
          : /^\d+$/.test(v) &&
            parseInt(v, 10) >= 1 &&
            parseInt(v, 10) <= 100,
      { message: "limit must be between 1 and 100" },
    )
    .transform((v) => (typeof v === "number" ? v : parseInt(v, 10))),
  cursor: z
    .string()
    .refine((v) => decodeArbiterDisputeCursor(v) !== null, {
      message: "cursor must be a valid pagination cursor",
    })
    .optional(),
});

type ArbiterProfileQuery = z.infer<typeof arbiterProfileQuerySchema>;

// ---------------------------------------------------------------------------
// GET /api/arbiters/:address?limit=&cursor=
// Per-arbiter dispute history and resolution outcomes (#1176).
// ---------------------------------------------------------------------------

router.get(
  "/:address",
  byWalletSecurityHeaders,
  walletLookupLimiter,
  validate(arbiterProfileParamsSchema, "params", (req) =>
    logger.warn("Invalid arbiter profile address", {
      address: truncateForLog(
        typeof req.params.address === "string" ? req.params.address : undefined,
      ),
    }),
  ),
  validate(arbiterProfileQuerySchema, "query", (req, error) =>
    logger.warn("Invalid arbiter profile query", rejectedQueryLogMeta(req, error)),
  ),
  (req: Request, res: Response) => {
    const address = req.params.address as string;
    setErrorContext(res, {
      operation: "arbiter-profile",
      address: maskAddress(address),
    });

    const { limit, cursor } = (req as RequestWithValidatedQuery)
      .validatedQuery as ArbiterProfileQuery;

    logger.info("Fetching arbiter dispute profile", {
      address: maskAddress(address),
      limit,
      hasCursor: Boolean(cursor),
    });

    const result = getArbiterDisputes(address, { limit, cursor });
    sendSuccess(res, result);
  },
);

export default router;
