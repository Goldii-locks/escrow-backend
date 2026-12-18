import { Router } from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import {
  decodeArbiterDirectoryCursor,
  getArbiterDirectory,
} from "../indexer/arbiters.js";
import { byWalletSecurityHeaders } from "../middleware/job-contract-security.js";
import { walletLookupLimiter } from "../middleware/rateLimiter.js";
import { setErrorContext } from "../middleware/error-handler.js";
import { validate, type RequestWithValidatedQuery } from "../middleware/validate.js";
import { sendSuccess } from "../utils/api-response.js";
import logger from "../utils/logger.js";
import { rejectedQueryLogMeta } from "../utils/log-redaction.js";

const router = Router();

const arbiterDirectoryQuerySchema = z.object({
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
    .refine((v) => decodeArbiterDirectoryCursor(v) !== null, {
      message: "cursor must be a valid pagination cursor",
    })
    .optional(),
});

type ArbiterDirectoryQuery = z.infer<typeof arbiterDirectoryQuerySchema>;

// ---------------------------------------------------------------------------
// GET /api/arbiters?limit=&cursor=
// Public arbiter directory ordered by disputesResolved DESC, address ASC (#1175).
// ---------------------------------------------------------------------------

router.get(
  "/",
  byWalletSecurityHeaders,
  walletLookupLimiter,
  validate(arbiterDirectoryQuerySchema, "query", (req, error) =>
    logger.warn("Invalid arbiters directory query", rejectedQueryLogMeta(req, error)),
  ),
  (req: Request, res: Response) => {
    setErrorContext(res, { operation: "arbiters-directory" });
    const { limit, cursor } = (req as RequestWithValidatedQuery)
      .validatedQuery as ArbiterDirectoryQuery;

    const result = getArbiterDirectory({ limit, cursor });
    sendSuccess(res, result);
  },
);

export default router;
