import { Router } from "express";
import type { Request, Response } from "express";
import {
  Contract,
  TransactionBuilder,
  nativeToScVal,
  Address,
  claimAutoReleaseRateLimit,
  claimAutoReleaseSecurityHeaders,
  validate,
  contractMilestoneParamsSchema,
  claimAutoReleaseBodySchema,
  logger,
  randomUUID,
  server,
  sendSuccess,
  sendError,
  truncateForLog,
} from "./shared.js";
import { config } from "../../config.js";
import { rejectedRequestLogMeta } from "../../utils/log-redaction.js";
import { getInclusionFee } from "../../utils/fee-helper.js";

import {
  claimAutoReleaseCache,
  inFlightClaimAutoReleaseRequests,
  CLAIM_AUTO_RELEASE_TTL,
  UNSIGNED_TX_TIMEOUT_S,
  unsignedTxValidUntil,
  setCachedBuildTx,
  isFreshBuildTx,
  type BuildTxPayload,
} from "./caches.js";
import { cachedSingleFlight } from "./dedupe.js";
import { formatError } from "../../utils/format-error.js";
import { requireKnownContract } from "../../middleware/known-contract.js";

const router = Router();

// ---------------------------------------------------------------------------
// POST /api/jobs/:contractId/milestones/:index/claim-auto-release
// ---------------------------------------------------------------------------

router.post(
  "/:contractId/milestones/:index/claim-auto-release",
  claimAutoReleaseSecurityHeaders,
  claimAutoReleaseRateLimit,
  validate(contractMilestoneParamsSchema, "params", (req) =>
    logger.warn("Invalid params for claim-auto-release", {
      contractId: truncateForLog(req.params.contractId),
      index: truncateForLog(req.params.index),
    }),
  ),
  validate(claimAutoReleaseBodySchema, "body", (req, error) =>
    logger.warn("Invalid body for claim-auto-release", rejectedRequestLogMeta(req, error)),
  ),
  requireKnownContract(),
  async (req: Request, res: Response) => {
    const contractId = req.params.contractId as string;
    const { index } = req.params;
    const { sourceAddress } = req.body;
    const cacheKey = `${contractId}:${index}:${sourceAddress}`;
    // Reuse the request id (#773); a fresh one when mounted without it.
    const traceId = req.id ?? randomUUID();
    const pathVars = { contractId, index, sourceAddress };

    logger.debug("Claim auto-release handler entered", {
      traceId,
      ...pathVars,
      params: req.params,
      bodyKeys: Object.keys(req.body),
    });

    logger.info("Claim auto-release request received", {
      traceId,
      ...pathVars,
    });

    try {
      logger.debug("Checking claim auto-release cache", { traceId, ...pathVars, cacheKey });
      logger.debug("Checking in-flight claim auto-release requests", { traceId, ...pathVars, cacheKey });
      const sourceRef = { current: "rpc" as "cache" | "in-flight" | "rpc" };
      const payload = await cachedSingleFlight({
        cache: claimAutoReleaseCache,
        inFlight: inFlightClaimAutoReleaseRequests,
        key: cacheKey,
        isFresh: isFreshBuildTx,
        onInFlightRegister: () => {
          logger.debug("In-flight promise registered", { traceId, ...pathVars, cacheKey });
        },
        onInFlightUnregister: () => {
          logger.debug("In-flight promise unregistered", { traceId, ...pathVars, cacheKey });
        },
        onError: (err) => {
          logger.debug("RPC promise rejected, clearing cache entry", {
            traceId,
            ...pathVars,
            cacheKey,
            error: formatError(err),
          });
        },
        log: (s) => {
          sourceRef.current = s;
          if (s === "cache") {
            const cached = claimAutoReleaseCache.get<BuildTxPayload>(cacheKey);
            logger.info("Claim auto-release XDR served from cache", {
              traceId,
              ...pathVars,
              source: "cache",
              xdrLength: cached?.xdr.length ?? 0,
            });
            logger.debug("Claim auto-release response body prepared", {
              traceId,
              ...pathVars,
              success: true,
              xdrLength: cached?.xdr.length ?? 0,
            });
            logger.info("Claim auto-release response sent", {
              traceId,
              ...pathVars,
              status: 200,
              success: true,
              cached: true,
              xdrLength: cached?.xdr.length ?? 0,
            });
          }
        },
        produce: async () => {
          logger.info("Fetching claim auto-release XDR from Stellar RPC", {
            traceId,
            ...pathVars,
          });

          const inclusionFee = await getInclusionFee(server);
          logger.debug("Building Stellar transaction for claim auto-release", {
            traceId,
            ...pathVars,
            fee: inclusionFee,
            timeout: UNSIGNED_TX_TIMEOUT_S,
          });
          const contract = new Contract(contractId);
          logger.debug("Fetching Stellar account", { traceId, ...pathVars });
          const account = await server.getAccount(sourceAddress as string);
          logger.debug("Stellar account fetched", { traceId, ...pathVars });

          const tx = new TransactionBuilder(account, {
            fee: inclusionFee,
            networkPassphrase: config.networkPassphrase,
          })
            .addOperation(
              contract.call(
                "claim_auto_release",
                Address.fromString(sourceAddress).toScVal(),
                nativeToScVal(Number(index), { type: "u32" }),
              ),
            )
            .setTimeout(UNSIGNED_TX_TIMEOUT_S)
            .build();

          logger.debug("Calling prepareTransaction on Stellar RPC", { traceId, ...pathVars });
          const prepared = await server.prepareTransaction(tx);
          const xdr = prepared.toXDR();
          const totalFee = String(prepared.fee);
          const resourceFee = String(
            BigInt(totalFee) >= BigInt(inclusionFee)
              ? BigInt(totalFee) - BigInt(inclusionFee)
              : 0n,
          );
          const payload: BuildTxPayload = {
            xdr,
            hash: Buffer.from(prepared.hash()).toString("hex"),
            validUntil: unsignedTxValidUntil(tx),
            fee: { total: totalFee, inclusion: String(inclusionFee), resource: resourceFee },
          };
          logger.debug("Storing claim auto-release XDR in cache", {
            traceId,
            ...pathVars,
            cacheKey,
            xdrLength: xdr.length,
            ttlSeconds: CLAIM_AUTO_RELEASE_TTL,
          });
          setCachedBuildTx(claimAutoReleaseCache, cacheKey, payload, CLAIM_AUTO_RELEASE_TTL);
          return payload;
        },
      });

      if (sourceRef.current === "cache") {
        sendSuccess(res, payload);
        return;
      }

      if (sourceRef.current === "in-flight") {
        logger.info("Claim auto-release XDR served from in-flight cache", {
          traceId,
          ...pathVars,
          source: "in-flight",
          xdrLength: payload.xdr.length,
        });
        logger.info("Claim auto-release response sent", {
          traceId,
          ...pathVars,
          status: 200,
          success: true,
          cached: true,
          inFlight: true,
          xdrLength: payload.xdr.length,
        });
        logger.debug("Claim auto-release response body prepared", {
          traceId,
          ...pathVars,
          success: true,
          xdrLength: payload.xdr.length,
        });
        sendSuccess(res, payload);
        return;
      }

      logger.info("Claim auto-release XDR built successfully", {
        traceId,
        ...pathVars,
        xdrLength: payload.xdr.length,
      });
      logger.info("Claim auto-release response sent", {
        traceId,
        ...pathVars,
        status: 200,
        success: true,
        cached: false,
        xdrLength: payload.xdr.length,
      });

      logger.debug("Claim auto-release response body prepared", {
        traceId,
        ...pathVars,
        success: true,
        xdrLength: payload.xdr.length,
      });
      sendSuccess(res, payload);
    } catch (err: unknown) {
      const message = formatError(err);
      const stack = err instanceof Error ? err.stack : undefined;
      logger.debug("Claim auto-release error caught", {
        traceId,
        ...pathVars,
        error: message,
        stack,
      });
      logger.error("Failed to build claim-auto-release tx", {
        traceId,
        ...pathVars,
        error: message,
        stack,
      });
      const clientError = "Internal server error";
      logger.debug("Claim auto-release error response body prepared", {
        traceId,
        ...pathVars,
        success: false,
        clientError,
      });
      logger.info("Claim auto-release response sent", {
        traceId,
        ...pathVars,
        status: 500,
        success: false,
        error: message,
      });
      sendError(res, 500, clientError);
    }
  },
);
export default router;
