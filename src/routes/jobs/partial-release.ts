import { Router } from "express";
import type { Request, Response } from "express";
import {
  nativeToScVal,
  Address,
  partialReleaseRateLimit,
  partialReleaseSecurityHeaders,
  sendError,
  validateWithFields,
  contractMilestoneParamsSchema,
  partialReleaseBodySchema,
  logger,
  randomUUID,
  sendSuccess,
  truncateForLog,
} from "./shared.js";
import { rejectedRequestLogMeta, maskAddress } from "../../utils/log-redaction.js";

import {
  partialReleaseCache,
  partialReleaseCacheKey,
  inFlightPartialReleaseRequests,
  setCachedBuildTx,
  isFreshBuildTx,
  PARTIAL_RELEASE_CACHE_TTL,
  type BuildTxPayload,
} from "./caches.js";
import { cachedSingleFlight } from "./dedupe.js";
import { SimError } from "./errors.js";
import { formatError } from "../../utils/format-error.js";
import { requireKnownContract } from "../../middleware/known-contract.js";
import { prepareUnsignedPayload } from "../../utils/soroban-call.js";

const router = Router();

// ---------------------------------------------------------------------------
// POST /api/jobs/:contractId/milestones/:index/partial-release
// ---------------------------------------------------------------------------
router.post(
  "/:contractId/milestones/:index/partial-release",
  partialReleaseSecurityHeaders,
  partialReleaseRateLimit,
  validateWithFields(contractMilestoneParamsSchema, "params", (req) =>
    logger.warn("Invalid params for partial-release", {
      contractId: truncateForLog(req.params.contractId),
      index: truncateForLog(req.params.index),
    }),
  ),
  validateWithFields(partialReleaseBodySchema, "body", (req, error) =>
    logger.warn("Invalid body for partial-release", rejectedRequestLogMeta(req, error)),
  ),
  requireKnownContract(),
  async (req: Request, res: Response) => {
    // Reuse the request id (#773); a fresh one when mounted without it.
    const traceId = req.id ?? randomUUID();
    try {
      const { contractId, index } = req.params;

      // Deliberately unauthenticated: this route only builds an unsigned XDR
      // for approve_partial that the caller's own wallet must sign. The key
      // protected nothing the signature doesn't already protect. Rate limited
      // via the route limiter rather than a key. (#693)

      const { amount, sourceAddress } = req.body;

      logger.debug("Partial-release handler entered", {
        traceId,
        contractId,
        index,
        ip: req.ip ?? req.socket?.remoteAddress,
      });

      logger.info("Processing partial-release", {
        traceId,
        contractId,
        index,
        amount,
        sourceAddress: maskAddress(sourceAddress),
      });

      const cacheKey = partialReleaseCacheKey(
        contractId as string,
        index as string,
        amount,
        sourceAddress,
      );

      logger.debug("Checking partial-release cache", { traceId, contractId, index, cacheKey });
      let wasInFlight = false;
      const payload = await cachedSingleFlight({
        cache: partialReleaseCache,
        inFlight: inFlightPartialReleaseRequests,
        key: cacheKey,
        isFresh: isFreshBuildTx,
        log: (source) => {
          if (source === "cache") {
            const cached = partialReleaseCache.get<BuildTxPayload>(cacheKey);
            logger.info("Partial-release XDR served from cache", {
              traceId,
              contractId,
              index,
              source: "cache",
              xdrLength: cached?.xdr.length ?? 0,
            });
          } else if (source === "in-flight") {
            wasInFlight = true;
          }
        },
        produce: async () => {
          const amountNum = BigInt(amount);
          const payload: BuildTxPayload = await prepareUnsignedPayload({
            contractId: contractId as string,
            method: "approve_partial",
            args: [
              Address.fromString(sourceAddress).toScVal(),
              nativeToScVal(Number(index), { type: "u32" }),
              nativeToScVal(amountNum, { type: "i128" }),
            ],
            sourceAddress: sourceAddress as string,
            onStage: (stage) => {
              logger.debug(`partial-release stage: ${stage}`, { traceId, contractId, index, stage });
            },
          });
          setCachedBuildTx(partialReleaseCache, cacheKey, payload, PARTIAL_RELEASE_CACHE_TTL);
          return payload;
        },
      });

      if (wasInFlight) {
        logger.info("Partial-release XDR served from in-flight cache", { contractId, index });
      }

      sendSuccess(res, payload);
    } catch (err: unknown) {
      if (err instanceof SimError) {
        logger.error("Failed to prepare transaction for partial release", {
          traceId,
          contractId: req.params.contractId,
          index: req.params.index,
          status: err.status,
          error: err.rawError ?? err.message,
        });
        sendError(res, err.status, err.message);
        return;
      }
      const errMsg = formatError(err);
      // Structured, server-side-only error detail – the client receives a clean
      // 500 body with no internal stack trace leakage (#117).
      logger.error("Unexpected error in partial release", {
        traceId,
        contractId: req.params.contractId,
        index: req.params.index,
        error: errMsg,
        stack: err instanceof Error ? err.stack : undefined,
      });
      sendError(res, 500, "Internal server error");
    }
  }
);
export default router;
