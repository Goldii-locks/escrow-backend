import { Router } from "express";
import type { Request, Response } from "express";
import {
  Address,
  jobWhitelistRateLimit,
  whitelistUpdateRateLimit,
  jobContractSecurityHeaders,
  sendError,
  sendSuccess,
  validate,
  contractIdParamsSchema,
  whitelistParamsSchema,
  whitelistUpdateRequestSchema,
  logger,
  server,
  scValToNative,
  buildSimulationTx,
  truncateForLog,
} from "./shared.js";
import { classifySimError, SimError } from "./errors.js";
import { rejectedRequestLogMeta } from "../../utils/log-redaction.js";
import type {
  UpdateWhitelistBody, WhitelistUpdateBody, WhitelistUpdateRequestBody,
} from "./shared.js";
import { whitelistCache ,
  inFlightWhitelistRequests,
} from "./caches.js";
import { cachedSingleFlight } from "./dedupe.js";
import { config } from "../../config.js";
import { formatError } from "../../utils/format-error.js";
import { requireKnownContract } from "../../middleware/known-contract.js";
import { safeCacheSet } from "../../utils/cache.js";
import { prepareUnsignedPayload } from "../../utils/soroban-call.js";

/**
 * Classifies a thrown error into an HTTP response. Extracted so the read
 * handler and both write handlers below share one place to fix the 401/404
 * special-casing instead of three (#1129). `kind` preserves each handler's
 * pre-existing, intentional difference: the read route always answers a
 * fixed generic message on an unclassified failure (nothing it does can be
 * retried differently by the caller), while the write routes echo
 * `classifySimError`'s message so a caller can tell a rejected transaction
 * apart from a timeout - except for a missing *account* (the admin signer),
 * which is a server-side misconfiguration, not a missing job, and is never
 * exposed to the client either way.
 */
function respondWithSimFailure(
  res: Response,
  err: unknown,
  contractId: string,
  kind: "fetch" | "update",
): void {
  // prepareUnsignedPayload wraps RPC failures in a SimError whose message is
  // already client-safe; classify on the original text instead.
  const message = err instanceof SimError ? err.rawError ?? formatError(err) : formatError(err);
  const notFoundLabel = kind === "fetch" ? "Job not found" : "Job not found for whitelist update";
  const unauthorizedLabel =
    kind === "fetch" ? "Unauthorized request" : "Unauthorized request for whitelist update";
  const failureLabel = kind === "fetch" ? "Failed to fetch whitelisted tokens" : "Failed to update whitelist";

  // Errors that already carry an HTTP status (set inside the read route's
  // produce() promise below; the write routes never attach one).
  const httpStatus = (err as { httpStatus?: number }).httpStatus;
  if (httpStatus !== undefined) {
    if (httpStatus === 404) {
      logger.warn(notFoundLabel, { contractId });
      sendError(res, 404, "Job not found");
      return;
    }
    logger.error(failureLabel, { contractId, error: message });
    sendError(res, httpStatus, "Internal server error");
    return;
  }

  // 401: classifySimError does not cover auth errors; handle them first.
  if (/unauthorized|invalid authentication/i.test(message)) {
    logger.warn(unauthorizedLabel, { contractId });
    sendError(res, 401, "Unauthorized");
    return;
  }

  const classified = classifySimError(message);
  const accountMissing = /account not found/i.test(message);
  const status = accountMissing ? 500 : classified.status;

  if (status === 404) {
    logger.warn(notFoundLabel, { contractId });
    sendError(res, 404, "Job not found");
    return;
  }

  logger.error(failureLabel, { contractId, error: message });
  const responseMessage =
    accountMissing || kind === "fetch" ? "Internal server error" : classified.message;
  sendError(res, status, responseMessage);
}

/** True when `contractId` is the configured escrow factory. */
function isFactory(contractId: string): boolean {
  return contractId === config.factoryContractId;
}

/**
 * Returns the correct read method for fetching the token list from a contract.
 * The factory exposes `get_allowed_tokens`; escrow contracts use `get_whitelisted_tokens`.
 */
function tokenReadMethod(contractId: string): string {
  return isFactory(contractId) ? "get_allowed_tokens" : "get_whitelisted_tokens";
}

/**
 * Returns the correct write methods for adding/removing a token from a contract's
 * allowlist. The factory uses `allow_token`/`deny_token`; escrow contracts use
 * `add_whitelisted_token`/`remove_whitelisted_token`.
 */
function tokenWriteMethods(contractId: string): { add: string; remove: string } {
  return isFactory(contractId)
    ? { add: "allow_token", remove: "deny_token" }
    : { add: "add_whitelisted_token", remove: "remove_whitelisted_token" };
}

const router = Router();

// ---------------------------------------------------------------------------
// GET /api/jobs/:contractId/whitelist – get whitelisted tokens
// ---------------------------------------------------------------------------
router.get(
  "/:contractId/whitelist",
  jobContractSecurityHeaders,
  jobWhitelistRateLimit,
  validate(whitelistParamsSchema, "params", (req) =>
    logger.warn("Invalid contractId provided", { contractId: truncateForLog(req.params.contractId) }),
  ),
  requireKnownContract(),
  async (req: Request, res: Response) => {
    const contractId = req.params.contractId as string;

    try {
      // Deliberately unauthenticated, for the same reason as GET /by-wallet
      // and GET /:contractId: reads on-chain state that anyone can simulate
      // against the public RPC themselves. The whitelist is a public list of
      // accepted token addresses; the browser cannot hold a secret. Rate
      // limited via the route limiter rather than a key. (#693)

      const tokens = await cachedSingleFlight<string[]>({
        cache: whitelistCache,
        inFlight: inFlightWhitelistRequests,
        key: contractId,
        log: (source) => {
          // The request logger's single end-of-request line already carries
          // this via res.locals.cacheSource (#1132); kept at debug so the
          // cache/in-flight path is still traceable without adding volume
          // to the production (info) level.
          res.locals.cacheSource = source;
          logger.debug("Whitelisted tokens cache lookup", { contractId, source });
        },
        produce: async () => {
          // Fetch whitelisted tokens from contract. The escrow factory keeps
          // its list under get_allowed_tokens: those are the tokens new
          // escrows may use.
          const tx = buildSimulationTx(contractId, tokenReadMethod(contractId));
          const result = await server.simulateTransaction(tx);

          // Handle simulation error
          if ("error" in result) {
            const errorMsg = String(result.error);
            // Contract not initialized: return empty token list
            if (errorMsg.includes("contract error #2") || errorMsg.includes("NotInitialized")) {
              safeCacheSet(whitelistCache, contractId, []);
              logger.debug("Whitelisted tokens fetched successfully", { contractId, tokenCount: 0 });
              return [];
            }
            // Classify and propagate all other errors via classifySimError (#908)
            logger.error("Failed to fetch whitelisted tokens: simulation error", { contractId, error: errorMsg });
            const { status } = classifySimError(errorMsg);
            throw Object.assign(new Error(errorMsg), { httpStatus: status });
          }

          // Parse successful result
          if ("result" in result && result.result?.retval) {
            // retval is an xdr.ScVal (scvVec of Address); decode it (#598).
            const decoded = scValToNative(result.result.retval);
            if (!Array.isArray(decoded) || !decoded.every((t) => typeof t === "string")) {
              logger.error("Failed to fetch whitelisted tokens: unexpected retval structure", { contractId });
              throw new Error("unexpected retval shape");
            }
            const parsedTokens: string[] = decoded;
            safeCacheSet(whitelistCache, contractId, parsedTokens);
            logger.debug("Whitelisted tokens fetched successfully", {
              contractId,
              tokenCount: parsedTokens.length,
            });
            return parsedTokens;
          }

          // Unexpected result structure
          logger.error("Failed to fetch whitelisted tokens: unexpected retval structure", { contractId });
          throw new Error("unexpected empty retval");
        },
      });

      sendSuccess(res, { tokens });
    } catch (err: unknown) {
      respondWithSimFailure(res, err, contractId, "fetch");
    }
  },
);
// ---------------------------------------------------------------------------
// POST /api/jobs/:contractId/whitelist/update – update whitelisted tokens
// ---------------------------------------------------------------------------
router.post(
  "/:contractId/whitelist/update",
  jobContractSecurityHeaders,
  whitelistUpdateRateLimit,
  validate(contractIdParamsSchema, "params", (req) =>
    logger.warn("Invalid contractId provided for whitelist update", { contractId: truncateForLog(req.params.contractId) }),
  ),
  validate(whitelistUpdateRequestSchema, "body", (req, error) =>
    logger.warn("Invalid body provided for whitelist update", rejectedRequestLogMeta(req, error)),
  ),
  requireKnownContract(),
  async (req: Request, res: Response) => {
    const contractId = req.params.contractId as string;
    const body = req.body as WhitelistUpdateRequestBody;
    const { addresses, tokens } = body as UpdateWhitelistBody;
    const { token, action, adminAddress } = body as WhitelistUpdateBody;
    // Bulk form supplies addresses/tokens; the single-token form supplies one.
    const isSingleTokenForm = token !== undefined;
    const targetAddresses = addresses ?? tokens ?? (token ? [token] : []);

    logger.info("Updating whitelist", { contractId, count: targetAddresses.length });

    // Deliberately unauthenticated: this route only builds an unsigned XDR
    // that the caller's own wallet must sign. The key protected nothing the
    // signature doesn't already protect. Rate limited via the route limiter
    // rather than a key. (#693)

    // The single-token form (`{ token, action, adminAddress }`) builds and
    // returns an unsigned transaction for the caller to sign, rather than
    // verifying the contract and echoing the address list back like the bulk
    // form below does.
    if (isSingleTokenForm) {
      // Unlike sourceAddress/adminAddress, `token` is the whitelisted
      // contract's address — already public via GET /:contractId/whitelist,
      // so masking it here buys no privacy and would only hide the detail
      // that makes this log useful (#1126).
      logger.info("Processing whitelist update", { contractId, token, action });

      try {
        const methods = tokenWriteMethods(contractId);
        const method =
          action === "remove"
            ? methods.remove
            : methods.add;

        // Shared build/prepare/fee-breakdown sequence (#1127); this route
        // only needs the xdr, not the fee breakdown, so the rest of the
        // payload is simply unused.
        const payload = await prepareUnsignedPayload({
          contractId,
          method,
          args: [new Address(adminAddress).toScVal(), new Address(token).toScVal()],
          sourceAddress: adminAddress || process.env.DEPLOYER_ADDRESS || "",
        });

        logger.info("Whitelist update transaction built", {
          contractId,
          token,
          action,
        });
        sendSuccess(res, { xdr: payload.xdr });
        return;
      } catch (err: unknown) {
        respondWithSimFailure(res, err, contractId, "update");
        return;
      }
    }

    // Bulk form ({ addresses | tokens }) is not executed on-chain: Soroban
    // allows only one host function call per transaction, so there is no
    // single signed transaction that applies a whole list. Reject it and
    // point the caller at the single-token form instead of replying
    // `updated: true` for work that was never done (#613).
    try {
      const tx = buildSimulationTx(contractId, tokenReadMethod(contractId));
      const result = await server.simulateTransaction(tx);

      if ("error" in result) {
        const errorMsg = String(result.error);
        // Uninitialized contract is not an error for the bulk-rejection path:
        // the contract exists; we just can't do a bulk update. Fall through.
        if (
          !errorMsg.includes("contract error #2") &&
          !errorMsg.includes("NotInitialized")
        ) {
          // Classify via classifySimError rather than ad-hoc regexes (#908).
          const { status, message: classified } = classifySimError(errorMsg);
          if (status === 404) {
            logger.warn("Job not found for whitelist update", { contractId });
            sendError(res, 404, "Job not found");
            return;
          }
          logger.error("Failed to verify contract for whitelist update", { contractId, error: errorMsg });
          sendError(res, status, classified);
          return;
        }
      }

      logger.warn("Bulk whitelist update rejected", { contractId, count: targetAddresses.length });
      sendError(
        res,
        400,
        "Bulk whitelist update is not supported: submit one { token, action, adminAddress } request per address to receive a signable transaction",
      );
    } catch (err: unknown) {
      respondWithSimFailure(res, err, contractId, "update");
    }
  },
);
export default router;
