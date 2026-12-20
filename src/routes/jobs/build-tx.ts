import { Router } from "express";
import type { Request, Response } from "express";
import {
  nativeToScVal,
  Address,
  buildTxRateLimit,
  buildTxSecurityHeaders,
  sendError,
  validateWithFields,
  buildTxBodySchema,
  logger,
  randomUUID,
} from "./shared.js";
import { rejectedRequestLogMeta, maskAddress } from "../../utils/log-redaction.js";
import { requireKnownContract } from "../../middleware/known-contract.js";
import { prepareUnsignedPayload, SimError } from "../../utils/soroban-call.js";

import {
  buildTxCache,
  buildTxCacheKey,
  inFlightBuildTxRequests,
  BUILD_TX_CACHE_TTL,
  setCachedBuildTx,
  isFreshBuildTx,
  getContractCacheGeneration,
  type BuildTxPayload,
} from "./caches.js";
import { cachedSingleFlight } from "./dedupe.js";
import { formatError } from "../../utils/format-error.js";

/** Minimal shape of a validated build-tx argument element. */
type ContractArg = { type: string; value: unknown };


/**
 * build-tx answers with the standard envelope and, additively, the prepared
 * transaction metadata (#962). The top-level `xdr` is kept, deprecated, because
 * the deployed frontend still reads it; drop it once it reads `data.xdr`.
 */
function sendBuildTxSuccess(res: Response, payload: BuildTxPayload): void {
  res.status(200).json({ success: true, data: payload, xdr: payload.xdr });
}

const router = Router();

// ---------------------------------------------------------------------------
// POST /api/jobs/build-tx – build an unsigned transaction for the frontend
// ---------------------------------------------------------------------------
router.post(
  "/build-tx",
  buildTxSecurityHeaders,
  // buildTxRateLimit supersedes the generic strictLimiter for this route.
  buildTxRateLimit,
  // Schema validation for POST /api/jobs/build-tx payload
  validateWithFields(buildTxBodySchema, "body", (req, error) =>
    logger.warn("Invalid build-tx request body", rejectedRequestLogMeta(req, error)),
  ),
  // Unknown contracts are rejected before any getAccount/prepareTransaction
  // call so build-tx cannot spend the shared RPC quota on arbitrary ids (#1091).
  requireKnownContract(),
  async (req: Request, res: Response) => {
    const { contractId, method, args, sourceAddress } = req.body;
    // Reuse the request id (#773); a fresh one when mounted without it.
    const traceId = req.id ?? randomUUID();
    const pathVars = { contractId, method, sourceAddress };
    // Masked copy for info-level logs: full addresses must never appear at
    // info, since the HTTP logger already records the caller's IP (#1126).
    const infoPathVars = { contractId, method, sourceAddress: maskAddress(sourceAddress) };

    try {
      // Validate for whitelist management methods
      if (method === "add_whitelisted_token" || method === "remove_whitelisted_token") {
        const typedArgs = (args as ContractArg[]) || [];
        const adminArg = typedArgs.find((a) => a.type === "address" && a.value);
        const tokenArg = typedArgs.find((a) => a.type === "address" && a.value && a !== adminArg);

        if (!adminArg || !tokenArg) {
          logger.warn("Missing admin/token args for whitelist management", {
            traceId,
            ...pathVars,
          });
          sendError(
            res,
            400,
            "Both admin (address) and token (address) arguments are required for whitelist management methods",
          );
          return;
        }
      }

      const cacheKey = buildTxCacheKey(contractId, method, sourceAddress, args || []);

      logger.debug("Checking build-tx cache", { traceId, ...pathVars, cacheKey });
      const payload = await cachedSingleFlight({
        cache: buildTxCache,
        inFlight: inFlightBuildTxRequests,
        key: cacheKey,
        isFresh: isFreshBuildTx,
        // The single informational line for the request (#1093): one line per
        // build-tx, naming where the XDR comes from. Status and duration are
        // already written by the HTTP request logger.
        log: (s) => {
          logger.info("Build-tx request processed", {
            traceId,
            ...infoPathVars,
            source: s,
          });
        },
        produce: async () => {
          const generationAtStart = getContractCacheGeneration(contractId as string);

          const toScVal = (a: ContractArg): ReturnType<typeof nativeToScVal> => {
            if (a.type === "address") return Address.fromString(String(a.value)).toScVal();
            if (a.type === "i128") return nativeToScVal(BigInt(String(a.value)), { type: "i128" });
            if (a.type === "u32") return nativeToScVal(a.value, { type: "u32" });
            if (a.type === "u64") return nativeToScVal(BigInt(String(a.value)), { type: "u64" });
            // A JS boolean always becomes scvBool; SDK v16 no longer types `type: "bool"`.
            if (a.type === "bool") return nativeToScVal(a.value);
            // Hex-encoded bytes, e.g. the BytesN<32> milestone spec hashes
            // and the salt `create_escrow` takes.
            if (a.type === "bytes") return nativeToScVal(Buffer.from(String(a.value), "hex"));
            if (a.type === "vec") {
              return nativeToScVal((a.value as ContractArg[]).map((item) => toScVal(item)));
            }
            // A unit enum variant is a one-symbol vec.
            if (a.type === "enum") return nativeToScVal([a.value], { type: "symbol" });
            if (a.type === "struct") {
              // #[contracttype] structs are maps keyed by field symbol, sorted.
              const fields = Object.keys(a.value as Record<string, ContractArg>).sort();
              return nativeToScVal(
                Object.fromEntries(fields.map((f) => [f, toScVal((a.value as Record<string, ContractArg>)[f])])),
                { type: Object.fromEntries(fields.map((f) => [f, ["symbol", null]])) },
              );
            }
            return nativeToScVal(a.value);
          };
          const scArgs = ((args as ContractArg[]) || []).map((a) => toScVal(a));

          const payload: BuildTxPayload = await prepareUnsignedPayload({
            contractId: contractId as string,
            method,
            args: scArgs,
            sourceAddress: sourceAddress as string,
            onStage: (stage, meta) => {
              if (stage === "build") {
                logger.debug("Building Stellar transaction for build-tx", {
                  traceId,
                  ...pathVars,
                  fee: meta?.fee,
                  timeout: meta?.timeout,
                });
              }
            },
          });
          const xdr = payload.xdr;
          // An indexed event invalidated this contract while the XDR was being
          // built: the payload may be stale, so serve it but do not cache it.
          if (getContractCacheGeneration(contractId as string) === generationAtStart) {
            logger.debug("Storing build-tx payload in cache", {
              traceId,
              ...pathVars,
              cacheKey,
              xdrLength: xdr.length,
              ttlSeconds: BUILD_TX_CACHE_TTL,
            });
            setCachedBuildTx(buildTxCache, cacheKey, payload, BUILD_TX_CACHE_TTL);
          } else {
            logger.debug("Skipping stale build-tx cache write after contract invalidation", {
              traceId,
              ...pathVars,
              cacheKey,
            });
          }
          return payload;
        },
      });

      sendBuildTxSuccess(res, payload);
    } catch (err: unknown) {
      const message = err instanceof SimError ? err.rawError ?? formatError(err) : formatError(err);
      const stack = err instanceof Error ? err.stack : undefined;
      logger.debug("Build-tx error caught", {
        traceId,
        ...pathVars,
        error: message,
        stack,
      });
      if (err instanceof SimError) {
        logger.error("Failed to build build-tx transaction", {
          traceId,
          ...pathVars,
          status: err.status,
          error: err.rawError ?? message,
        });
        sendError(res, err.status, err.message);
        return;
      }
      logger.error("Failed to build build-tx transaction", {
        traceId,
        ...pathVars,
        error: message,
        stack,
      });
      sendError(res, 500, "Internal server error");
    }
  },
);
export default router;
