import { Router } from "express";
import type { Request, Response } from "express";
import {
  submitRateLimit,
  submitSecurityHeaders,
  sendError,
  sendSuccess,
  validate,
  submitBodySchema,
  logger,
  randomUUID,
  server,
  maskAddress,
  TransactionBuilder,
} from "./shared.js";
import { config } from "../../config.js";
import { rejectedRequestLogMeta, xdrLogMeta } from "../../utils/log-redaction.js";

import {
  submitCache,
  submitCacheKey,
  inFlightSubmitRequests,
} from "./caches.js";
import { cachedSingleFlight } from "./dedupe.js";
import { safeCacheSet } from "../../utils/cache.js";
import {
  classifyRejectedSubmit,
  classifySubmitError,
} from "./errors.js";

const router = Router();

// ---------------------------------------------------------------------------
// POST /api/jobs/submit – submit a signed transaction
// Caches results by the transaction hash so identical submissions deduplicate
// without storing the 1–2 kB signed XDR as a cache key (#1043).
// ---------------------------------------------------------------------------

router.post(
  "/submit",
  submitSecurityHeaders,
  submitRateLimit,
  // A signed XDR is a replayable transaction: log its length and a hash
  // prefix only, never the envelope or the rest of the body (#680).
  validate(submitBodySchema, "body", (req, error) =>
    logger.warn("Invalid submit request body", {
      ...rejectedRequestLogMeta(req, error),
      ...xdrLogMeta(req.body?.signedXdr),
    }),
  ),
  async (req: Request, res: Response) => {
    const { signedXdr, sourceAddress } = req.body as { signedXdr: string; sourceAddress?: string };
    // Reuse the request id (#773); a fresh one when mounted without it.
    const traceId = req.id ?? randomUUID();

    logger.info("Submit transaction request received", {
      traceId,
      ...xdrLogMeta(signedXdr),
      ...(sourceAddress && { sourceAddress: maskAddress(sourceAddress) }),
    });

    // Decode before the cache / single-flight / RPC path: an undecodable
    // envelope is a client error, not a submission failure (#1089).
    let tx: ReturnType<typeof TransactionBuilder.fromXDR>;
    try {
      tx = TransactionBuilder.fromXDR(signedXdr, config.networkPassphrase);
    } catch {
      logger.warn("Malformed transaction XDR", { traceId, ...xdrLogMeta(signedXdr) });
      sendError(res, 400, "Malformed transaction XDR");
      return;
    }

    try {
      const cacheKey = submitCacheKey(signedXdr);
      const sourceRef = { current: "rpc" as "cache" | "in-flight" | "rpc" };
      const result = await cachedSingleFlight<unknown>({
        cache: submitCache,
        inFlight: inFlightSubmitRequests,
        key: cacheKey,
        log: (s) => {
          sourceRef.current = s;
          if (s === "cache") {
            logger.info("Submit result served from cache", { traceId, source: "cache" });
          } else if (s === "in-flight") {
            logger.info("Submit result served from in-flight cache", { traceId, source: "in-flight" });
          } else if (s === "rpc") {
            logger.info("Submitting transaction to network", { traceId });
          }
        },
        produce: async () => {
          const resTx = await server.sendTransaction(tx);
          // Only cache successful submissions. ERROR and TRY_AGAIN_LATER must
          // never be cached: the former would mask the failure as success on
          // retry, the latter would serve stale advice instead of resubmitting
          // (#614).
          const txStatus = (resTx as { status?: string })?.status;
          if (txStatus === "PENDING" || txStatus === "DUPLICATE") {
            safeCacheSet(submitCache, cacheKey, resTx);
          }
          return resTx;
        },
      });

      if (sourceRef.current === "cache" || sourceRef.current === "in-flight") {
        sendSuccess(res, result);
        return;
      }

      const txResult = result as Record<string, unknown>;
      const txStatus = txResult?.status as string | undefined;

      // The RPC resolves (does not throw) for rejected and overloaded
      // states — classify them instead of reporting success (#614).
      if (txStatus === "ERROR") {
        const rawDetail =
          typeof txResult?.errorResult === "string"
            ? (txResult.errorResult as string)
            : JSON.stringify(txResult?.errorResult ?? txResult);
        const { status, message, errorCode } = classifyRejectedSubmit(txResult.errorResult);
        logger.warn("Transaction rejected by network", { traceId, errorCode, detail: rawDetail });
        sendError(res, status, message, errorCode);
        return;
      }
      if (txStatus === "TRY_AGAIN_LATER") {
        logger.warn("RPC overloaded, client should retry", { traceId });
        res.setHeader("Retry-After", "5");
        sendError(res, 503, "Network busy, retry submission");
        return;
      }

      logger.info("Transaction submitted successfully", {
        traceId,
        status: txResult?.status,
        hash: txResult?.hash,
      });

      sendSuccess(res, result);
    } catch (err: unknown) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      logger.error("Failed to submit transaction", { traceId, error: rawMessage });
      const { status, message } = classifySubmitError(rawMessage);
      sendError(res, status, message);
    }
  },
);
export default router;
