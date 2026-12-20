import { Router } from "express";
import type { Request, Response } from "express";
import {
  nativeToScVal,
  scValToNative,
  jobContractRateLimit,
  jobContractSecurityHeaders,
  sendError,
  sendSuccess,
  validate,
  contractIdParamsSchema,
  feePreviewQuerySchema,
  logger,
  isValidStellarContractId,
  server,
  parseJobFromResult,
  escrowStateFlagsFromResult,
  type ParsedJob,
  convertScValToNativeStrings,
  maskAddress,
  buildSimulationTx,
  truncateForLog,
  rejectedQueryLogMeta,
} from "./shared.js";
import { buildTxArgSchema } from "../../schemas/jobs.js";
import { getCachedJobState } from "../../indexer/job-state-cache.js";
import { requireKnownContract } from "../../middleware/known-contract.js";
import type {
  RequestWithValidatedQuery,
  FeePreviewQuery,
} from "./shared.js";
import {
  feePreviewCache,
  inFlightFeePreviewRequests,
} from "./caches.js";
import { cachedSingleFlight } from "./dedupe.js";
import {
  SimError,
  classifySimError,
} from "./errors.js";
import { formatError } from "../../utils/format-error.js";
import { Address } from "@stellar/stellar-sdk";
import { safeCacheSet } from "../../utils/cache.js";

const router = Router();

// ---------------------------------------------------------------------------
// GET|POST /api/jobs/query – allowlisted read-only contract views (#696)
// ---------------------------------------------------------------------------
// The frontend calls this path; arbitrary method simulation is never allowed.
export const READ_ONLY_QUERY_METHODS = new Set([
  "is_paused", // compat alias; mapped to is_emergency_paused (#1165)
  "is_emergency_paused",
  "get_whitelisted_tokens",
  "get_platform_fee_allocation",
  "get_escrow_state",
  "get_reputation",
  "get_revision_count",
]);

const QUERY_METHOD_ARG_SPECS: Record<string, Array<"address" | "u32">> = {
  get_reputation: ["address"],
  get_revision_count: ["u32"],
};

async function handleReadOnlyQuery(req: Request, res: Response): Promise<void> {
  const contractId = req.method === "GET" ? req.query.contractId : req.body?.contractId;
  const method = req.method === "GET" ? req.query.method : req.body?.method;
  const rawArgs = req.method === "GET" ? req.query.args : req.body?.args;
  if (typeof contractId !== "string" || !contractId.trim()) {
    sendError(res, 400, "contractId is required");
    return;
  }
  if (!isValidStellarContractId(contractId)) {
    sendError(res, 400, "contractId must be a valid Stellar contract address (C...)");
    return;
  }
  if (typeof method !== "string" || !READ_ONLY_QUERY_METHODS.has(method)) {
    sendError(res, 400, "Unsupported query method");
    return;
  }

  // Compat: is_paused is not a contract function (#1165).
  const simulatedMethod = method === "is_paused" ? "is_emergency_paused" : method;
  const spec = QUERY_METHOD_ARG_SPECS[simulatedMethod] ?? [];

  const args: Array<{ type: string; value: unknown }> = [];
  if (rawArgs !== undefined) {
    if (!Array.isArray(rawArgs)) {
      sendError(res, 400, "args must be an array");
      return;
    }
    // Validate each arg using the build-tx argument format.
    for (const [i, arg] of rawArgs.entries()) {
      const parsed = buildTxArgSchema.safeParse(arg);
      if (!parsed.success) {
        sendError(res, 400, parsed.error.issues[0]?.message ?? `Invalid args[${i}]`);
        return;
      }
      args.push(parsed.data as { type: string; value: unknown });
    }
  }

  if (spec.length === 0 && args.length > 0) {
    sendError(res, 400, `${method} does not accept arguments`);
    return;
  }
  if (spec.length > 0) {
    if (args.length !== spec.length) {
      sendError(res, 400, `${method} requires ${spec.length} argument(s)`);
      return;
    }
    for (let i = 0; i < spec.length; i++) {
      if (args[i].type !== spec[i]) {
        sendError(res, 400, `${method} argument ${i + 1} must be ${spec[i]}`);
        return;
      }
    }
  }

  try {
    const scArgs = args.map((a) => {
      if (a.type === "address") return Address.fromString(String(a.value)).toScVal();
      if (a.type === "u32") return nativeToScVal(Number(a.value), { type: "u32" });
      if (a.type === "u64") return nativeToScVal(BigInt(String(a.value)), { type: "u64" });
      if (a.type === "i128") return nativeToScVal(BigInt(String(a.value)), { type: "i128" });
      if (a.type === "bool") return nativeToScVal(a.value);
      return nativeToScVal(a.value);
    });
    const tx = buildSimulationTx(contractId, simulatedMethod, ...scArgs);
    const result = await server.simulateTransaction(tx);

    if ("error" in result) {
      const { status, message } = classifySimError(String(result.error));
      sendError(res, status, message);
      return;
    }
    if (!("result" in result) || !result.result?.retval) {
      sendError(res, 500, "Internal server error");
      return;
    }

    // i128/u64 values decode to bigint, which JSON cannot carry; send strings.
    sendSuccess(res, {
      contractId,
      method,
      result: convertScValToNativeStrings(scValToNative(result.result.retval)),
    });
  } catch (err: unknown) {
    const { status, message } = classifySimError(formatError(err));
    logger.error("Read-only contract query failed", {
      contractId,
      method,
      error: err instanceof Error ? err.message : String(err),
      status,
    });
    sendError(res, status, status === 500 ? "Internal server error" : message);
  }
}

router.get("/query", jobContractSecurityHeaders, jobContractRateLimit, requireKnownContract(), handleReadOnlyQuery);
router.post("/query", jobContractSecurityHeaders, jobContractRateLimit, requireKnownContract(), handleReadOnlyQuery);

// GET /api/jobs/whitelisted-tokens?contractId= – alias the frontend calls (#696).
router.get("/whitelisted-tokens", (req: Request, res: Response) => {
  const contractId = req.query.contractId;
  if (typeof contractId !== "string" || !contractId.trim()) {
    sendError(res, 400, "contractId is required");
    return;
  }
  // Redirect relative to wherever this router is mounted (/api/jobs or
  // /api/v1/jobs), not to the site root.
  res.redirect(307, `${req.baseUrl}/${encodeURIComponent(contractId)}/whitelist`);
});
// ---------------------------------------------------------------------------
// GET /api/jobs/:contractId/fee-preview – simulate calculate_platform_fee_split
// ---------------------------------------------------------------------------

router.get(
  "/:contractId/fee-preview",
  jobContractSecurityHeaders,
  jobContractRateLimit,
  validate(contractIdParamsSchema, "params", (req) =>
    logger.warn("Invalid contractId provided", { contractId: truncateForLog(req.params.contractId) }),
  ),
  requireKnownContract(),
  validate(feePreviewQuerySchema, "query", (req, error) =>
    logger.warn("Invalid fee-preview query", rejectedQueryLogMeta(req, error)),
  ),
  async (req: Request, res: Response) => {
    const contractId = req.params.contractId as string;
    const { amount } = (req as RequestWithValidatedQuery)
      .validatedQuery as FeePreviewQuery;
    const cacheKey = `${contractId}:${amount}`;

    try {
      const split = await cachedSingleFlight<Record<string, unknown>>({
        cache: feePreviewCache,
        inFlight: inFlightFeePreviewRequests as Map<string, Promise<Record<string, unknown>>>,
        key: cacheKey,
        log: (source) => {
          // The request logger's single end-of-request line already carries
          // this via res.locals.cacheSource (#1132); kept at debug here so
          // the path is still traceable without an extra info-level line on
          // every poll of this endpoint.
          res.locals.cacheSource = source;
          if (source !== "rpc") {
            logger.debug("Fee preview served from cache", { contractId, amount, source });
          }
        },
        produce: async () => {
          const tx = buildSimulationTx(
            contractId,
            "calculate_platform_fee_split",
            nativeToScVal(BigInt(amount), { type: "i128" }),
          );

          // Read-only simulation only – never submits a transaction (#719).
          const result = await server.simulateTransaction(tx);

          if ("error" in result) {
            const { status, message } = classifySimError(String(result.error));
            throw new SimError(status, message);
          }

          if ("result" in result && result.result?.retval) {
            const retval = scValToNative(result.result.retval);
            const splitObj = convertScValToNativeStrings(retval) as Record<
              string,
              unknown
            >;
            safeCacheSet(feePreviewCache, cacheKey, splitObj);
            return splitObj;
          }

          throw new SimError(500, "Internal server error");
        },
      });

      sendSuccess(res, split);
    } catch (err: unknown) {
      // Failures are never cached; the client only sees a classified status
      // and a fixed message, never the raw RPC error.
      if (err instanceof SimError) {
        sendError(res, err.status, err.message);
        return;
      }
      logger.error("Failed to compute fee preview", {
        contractId,
        amount,
        error: formatError(err),
      });
      sendError(res, 500, "Internal server error");
    }
  },
);

// GET /api/jobs/:contractId - get job state
router.get(
  "/:contractId",
  jobContractSecurityHeaders,
  jobContractRateLimit,
  validate(contractIdParamsSchema, "params", (req) =>
    logger.warn("Invalid contractId provided", { contractId: truncateForLog(req.params.contractId) }),
  ),
  requireKnownContract(),
  async (req: Request, res: Response) => {
    const contractId = req.params.contractId as string;

    logger.debug("Fetching job", { contractId });

    // Deliberately unauthenticated, for the same reason as
    // GET /by-wallet/:address above: this reads contract state that anyone can
    // simulate against the public RPC themselves. Rate limited at nginx via
    // zone=api_public_read rather than by a key the browser would have to ship.

    try {
      // Cached for JOB_STATE_CACHE_TTL_S with concurrent misses sharing one
      // simulation; the poller invalidates the entry when it indexes a new
      // event for this contract (#679).
      const { value: job, source } = await getCachedJobState<ParsedJob>(contractId, async () => {
        const simulate = async (method: "get_escrow_state" | "get_job") => {
          const tx = buildSimulationTx(contractId, method);
          return server.simulateTransaction(tx);
        };

        let method: "get_escrow_state" | "get_job" = "get_escrow_state";
        let result = await simulate(method);

        if ("error" in result) {
          // Older contracts may not expose get_escrow_state; fall back to get_job.
          const msg = String(result.error);
          if (/not found|unrecognized|missing|unknown|no such/i.test(msg)) {
            method = "get_job";
            result = await simulate(method);
          }
        }

        if ("error" in result) {
          const { status, message } = classifySimError(String(result.error));
          if (status === 404) return null;
          logger.error("Failed to fetch job", { contractId, error: String(result.error), status, method });
          throw new SimError(status, message);
        }

        const base = parseJobFromResult(result, contractId);
        if (!base) return null;
        // Older contracts answered via get_job carry no lock flags.
        const flags = escrowStateFlagsFromResult(method === "get_escrow_state" ? result : {});
        return { ...base, ...flags };
      });

      // Carried on the request logger's single end-of-request line via
      // res.locals.cacheSource (#1132) instead of an extra info line here.
      res.locals.cacheSource = source;
      if (source !== "rpc") {
        logger.debug("Job state served from cache", { contractId, source });
      }

      if (!job) {
        logger.warn("Job not found", { contractId });
        sendError(res, 404, "Job not found");
        return;
      }

      logger.debug("Job fetched successfully", {
        contractId,
        client: maskAddress(job.client),
        freelancer: maskAddress(job.freelancer),
        arbiter: maskAddress(job.arbiter),
        token: maskAddress(job.token),
        funded: job.funded,
        milestoneCount: job.milestones.length,
      });
      logger.debug("Job fetched successfully (full addresses)", {
        contractId,
        client: job.client,
        freelancer: job.freelancer,
        arbiter: job.arbiter,
        token: job.token,
      });
      sendSuccess(res, job);
    } catch (err: unknown) {
      if (err instanceof SimError) {
        sendError(res, err.status, err.message);
        return;
      }
      const { status, message } = classifySimError(formatError(err));
      logger.error("Failed to fetch job", { contractId, error: formatError(err) });
      sendError(res, status, status === 500 ? "Internal server error" : message);
    }
  },
);
export default router;
