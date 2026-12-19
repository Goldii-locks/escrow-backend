import type { NextFunction, Request, Response } from "express";
import NodeCache from "node-cache";
import { config } from "../config.js";
import { getDb } from "../indexer/db.js";
import { isValidStellarContractId } from "../utils/stellar.js";
import { sendError } from "../utils/api-response.js";
import logger from "../utils/logger.js";

// ---------------------------------------------------------------------------
// Known-contract gate (#1091)
// ---------------------------------------------------------------------------
// A syntactically valid `C...` strkey is not enough: `POST /build-tx` and the
// other `:contractId` routes feed the value straight into `server.getAccount`
// / `server.prepareTransaction` / simulations on the shared RPC quota, so any
// caller could otherwise make the backend simulate arbitrary contracts.
//
// A contract is accepted when this deployment serves it:
//   1. it is the configured CONTRACT_ID (or the configured factory), or
//   2. it appears in the indexer's `events` table, or
//   3. it is registered in the factory's registry (`monitored_contracts`,
//      where the poller records contracts created by the escrow factory).
// Everything else is a 404 answered before any RPC call, with no extra RPC
// spent on the check itself.

/**
 * How long a positive lookup stays valid (#1091). Short enough that a
 * contract removed from the deployment stops being served quickly, long
 * enough that a hot route does not query SQLite on every request.
 */
const KNOWN_CONTRACT_CACHE_TTL_S = 60;

const knownContractCache = new NodeCache({
  stdTTL: KNOWN_CONTRACT_CACHE_TTL_S,
  useClones: false,
  maxKeys: config.cacheMaxKeys,
});

/** Drop cached lookups; used by tests that re-seed contracts. */
export function resetKnownContractCache(): void {
  knownContractCache.flushAll();
}

/**
 * True when this deployment serves `contractId`. Configured ids are read
 * live from the environment (so a changed CONTRACT_ID takes effect at once);
 * SQLite lookups are cached for `KNOWN_CONTRACT_CACHE_TTL_S`.
 *
 * Only positive results are cached: a contract indexed a moment later must
 * be usable immediately, and a negative result is one indexed `SELECT` that
 * the route rate limiters already bound.
 */
function isKnownContract(contractId: string): boolean {
  if (contractId === config.contractId) return true;
  const factoryId = process.env.FACTORY_CONTRACT_ID;
  if (factoryId && contractId === factoryId) return true;

  const cached = knownContractCache.get<boolean>(contractId);
  if (cached !== undefined) return cached;

  let known: boolean;
  try {
    const db = getDb();
    known = Boolean(
      db
        .prepare("SELECT 1 FROM events WHERE contract_id = ? LIMIT 1")
        .get(contractId) ??
        // The factory's registry (#660): contracts the poller has registered
        // for indexing, including children created by the escrow factory.
        db
          .prepare("SELECT 1 FROM monitored_contracts WHERE contract_id = ? LIMIT 1")
          .get(contractId),
    );
  } catch {
    // No schema yet (fresh install, test fixture): treat as not known and
    // do not cache, so the answer heals as soon as the schema exists.
    return false;
  }

  if (known) knownContractCache.set(contractId, true, KNOWN_CONTRACT_CACHE_TTL_S);
  return known;
}

function contractIdFromRequest(req: Request): string | undefined {
  const fromParams = req.params?.contractId;
  if (typeof fromParams === "string" && fromParams.length > 0) return fromParams;
  const body = req.body as Record<string, unknown> | undefined;
  if (typeof body?.contractId === "string" && body.contractId.length > 0) {
    return body.contractId;
  }
  const fromQuery = req.query?.contractId;
  if (typeof fromQuery === "string" && fromQuery.length > 0) return fromQuery;
  return undefined;
}

/**
 * Express gate: 404 when the request's `contractId` is well formed but not
 * served by this deployment. Mount it after the route's schema validation so
 * malformed ids still get their 400, and before the handler so no RPC call
 * is ever made for an unknown contract.
 */
export function requireKnownContract() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const contractId = contractIdFromRequest(req);
    // Missing or malformed ids belong to the route's schema validation
    // (400); only a well-formed strkey reaches the known-contract check.
    if (!contractId || !isValidStellarContractId(contractId)) {
      next();
      return;
    }
    if (isKnownContract(contractId)) {
      next();
      return;
    }
    logger.warn("Rejected request for unknown contract", {
      contractId,
      method: req.method,
      path: req.originalUrl,
    });
    sendError(res, 404, "Contract not found");
  };
}
