import { Router } from "express";
import type { Request, Response } from "express";
import {
  getJobsByWallet,
  byWalletSecurityHeaders,
  sendSuccess,
  validate,
  byWalletParamsSchema,
  byWalletQuerySchema,
  logger,
  maskAddress,
} from "./shared.js";
import { rejectedQueryLogMeta, truncateForLog } from "../../utils/log-redaction.js";
import { walletLookupLimiter } from "../../middleware/rateLimiter.js";
import { setErrorContext } from "../../middleware/error-handler.js";
import type {
  RequestWithValidatedQuery,
  ByWalletQuery,
} from "./shared.js";

const router = Router();

// ---------------------------------------------------------------------------
// GET /api/jobs/by-wallet/:address
// Returns all jobs (from local SQLite event index) where the address is
// the client, freelancer, or arbiter.
// Query params: ?page=1&limit=10
// ---------------------------------------------------------------------------


router.get(
  "/by-wallet/:address",
  byWalletSecurityHeaders,
  walletLookupLimiter,
  validate(byWalletParamsSchema, "params", (req) =>
    logger.warn("Invalid by-wallet address", { address: truncateForLog(req.params.address) }),
  ),
  validate(byWalletQuerySchema, "query", (req, error) =>
    logger.warn("Invalid by-wallet query", rejectedQueryLogMeta(req, error)),
  ),
  async (req: Request, res: Response) => {
    const address = req.params.address as string;
    setErrorContext(res, { operation: "jobs-by-wallet", address: maskAddress(address) });

    // Deliberately unauthenticated. Every field this returns (contract_id,
    // role, milestone_count, latest_event_type, latest_ledger,
    // latest_timestamp) is derived from Soroban contract events that the
    // indexer reads from public RPC, so an API key here protected nothing
    // that is not already on the ledger. It only stopped the browser, which
    // cannot hold a secret, from reading its own job list.
    //
    // It is still a reverse index (address -> contracts) that the chain does
    // not offer directly, so nginx rate limits this path separately. See
    // escrow-frontend/nginx.conf, zone=api_public_read.

    const { page, limit, role, state, cursor, q } = (req as RequestWithValidatedQuery)
      .validatedQuery as ByWalletQuery;

    logger.info("Fetching jobs by wallet", {
      address: maskAddress(address),
      page,
      limit,
      role,
      state,
      hasCursor: Boolean(cursor),
      hasQuery: Boolean(q),
    });
    logger.debug("Fetching jobs by wallet (full address)", {
      address,
      page,
      limit,
      role,
      state,
      cursor,
      q,
    });
    const result = await getJobsByWallet(address, page, limit, { role, state, cursor, q });
    logger.info("Jobs lookup completed", {
      address: maskAddress(address),
      page,
      limit,
      role,
      state,
      hasCursor: Boolean(cursor),
      hasQuery: Boolean(q),
      total: result.total,
    });
    logger.debug("Jobs lookup completed (full address)", {
      address,
      page,
      limit,
      role,
      state,
      cursor,
      q,
      total: result.total,
    });
    sendSuccess(res, result);
  },
);
export default router;
