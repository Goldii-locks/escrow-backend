import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import {
  Contract,
  Networks,
  TransactionBuilder,
  BASE_FEE,
  nativeToScVal,
  scValToNative,
  Address,
} from "@stellar/stellar-sdk";
import {
  getJobsByWallet,
  getEventsByContract,
  iterateEventsByContract,
  saveJobDraft,
  getJobDraftById,
} from "../../indexer/db.js";
import {
  jobContractRateLimit,
  jobWhitelistRateLimit,
  whitelistUpdateRateLimit,
  partialReleaseRateLimit,
  buildTxRateLimit,
  timeRemainingRateLimit,
  createJobDraftRateLimit,
  claimAutoReleaseRateLimit,
  submitRateLimit,
} from "../../middleware/job-contract-rate-limit.js";
import {
  jobContractSecurityHeaders,
  createJobDraftSecurityHeaders,
  submitSecurityHeaders,
  timeRemainingSecurityHeaders,
  byWalletSecurityHeaders,
  partialReleaseSecurityHeaders,
  claimAutoReleaseSecurityHeaders,
  updateWhitelistSecurityHeaders,
  buildTxSecurityHeaders,
} from "../../middleware/job-contract-security.js";
import { sendError, sendSuccess } from "../../utils/api-response.js";
import { config } from "../../config.js";
import { validate, validateWithFields } from "../../middleware/validate.js";
import type { RequestWithValidatedQuery } from "../../middleware/validate.js";
import { createJobDraftValidation } from "../../middleware/create-job-draft-validation.js";
import {
  contractIdParamsSchema,
  whitelistParamsSchema,
  contractMilestoneParamsSchema,
  draftIdParamsSchema,
  // Schema for building transaction requests
  buildTxBodySchema,
  submitBodySchema,
  partialReleaseBodySchema,
  claimAutoReleaseBodySchema,
  byWalletParamsSchema,
  byWalletQuerySchema,
  createJobDraftBodySchema,
  createJobDraftLegacyBodySchema,
  whitelistUpdateBodySchema,
  whitelistUpdateRequestSchema,
  feePreviewQuerySchema,
  historyQuerySchema,
  type ByWalletQuery,
  type CreateJobDraftBody,
  type CreateJobDraftLegacyBody,
  type UpdateWhitelistBody,
  type WhitelistUpdateBody,
  type WhitelistUpdateRequestBody,
  type FeePreviewQuery,
} from "../../schemas/jobs.js";import {
  server,
  getRpcUrl,
  simulationSource,
  buildSimulationTx,
} from "../../utils/soroban-call.js";
import logger from "../../utils/logger.js";
import { redactUrl, redactUrlsInText } from "../../utils/log-redaction.js";
import { isValidStellarAddress, isValidStellarContractId } from "../../utils/stellar.js";
import { randomUUID } from "crypto";

// maskAddress lives in utils/log-redaction.ts (#866); re-exported for routes.
export { maskAddress, truncateForLog, rejectedQueryLogMeta } from "../../utils/log-redaction.js";

export function getContractId(): string {
  return config.contractId;
}
// The RPC Server and read-simulation source live in utils/soroban-call.ts
// (#620); re-exported here for the route modules. The network passphrase is
// read from config.networkPassphrase (#1076).
export { server, getRpcUrl, simulationSource, buildSimulationTx };


/**
 * #876: Map a network passphrase to a human-readable label for startup logs.
 * Unknown passphrases (quickstart, futurenet forks, custom networks) are
 * reported as "custom" so the log never implies mainnet by default.
 */
export function describeNetwork(passphrase: string): string {
  switch (passphrase) {
    case Networks.PUBLIC:
      return "public";
    case Networks.TESTNET:
      return "testnet";
    case Networks.FUTURENET:
      return "futurenet";
    case Networks.STANDALONE:
      return "standalone";
    default:
      return "custom";
  }
}

/**
 * #692: Validate that the configured SOROBAN_NETWORK_PASSPHRASE matches the
 * passphrase the RPC server actually reports. Called once at startup.
 *
 * Throws with a descriptive message on any mismatch so the process exits
 * before serving any traffic with the wrong network config.
 */
export async function assertRpcNetworkMatches(): Promise<void> {
  const localPassphrase = config.networkPassphrase;
  const rpcUrl = getRpcUrl();

  let rpcPassphrase: string;
  try {
    const network = await server.getNetwork();
    rpcPassphrase = network.passphrase;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Startup network check failed – could not reach RPC at ${redactUrl(rpcUrl)}: ${redactUrlsInText(msg)}`,
    );
  }

  if (rpcPassphrase !== localPassphrase) {
    throw new Error(
      `Network passphrase mismatch: RPC reported "${rpcPassphrase}" ` +
        `but SOROBAN_NETWORK_PASSPHRASE is set to "${localPassphrase}". ` +
        `Refusing to start to prevent transactions being built for the wrong network.`,
    );
  }

  logger.info("RPC network verified", {
    network: describeNetwork(rpcPassphrase),
    rpc: redactUrl(rpcUrl),
  });
}


// ---------------------------------------------------------------------------
// Helper: parse job fields out of a successful simulation result
// ---------------------------------------------------------------------------

/** A decoded Soroban Address: an account (G...) or a contract (C...). */
const decodedAddressSchema = z
  .string()
  .refine((v) => isValidStellarAddress(v) || isValidStellarContractId(v));

/** scValToNative yields bigint for 64-bit and wider integers, number below. */
const decodedIntegerSchema = z.union([z.bigint(), z.number().int()]);

const decodedEnumSchema = z.union([
  z.string(),
  z.tuple([z.string()]).transform(([s]) => s),
]);

/**
 * The contract's Job / EscrowState struct as decoded by scValToNative (#1081).
 * `nullish` fields may be missing (older contracts) or void, and are returned
 * as null. Accepts both get_job and get_escrow_state shapes.
 */
const decodedJobSchema = z.object({
  client: decodedAddressSchema,
  freelancer: decodedAddressSchema,
  arbiter: decodedAddressSchema,
  token: decodedAddressSchema,
  funded: z.boolean().nullish(),
  auto_release_seconds: decodedIntegerSchema.nullish(),
  funding_mode: decodedEnumSchema.nullish(),
  funded_at: decodedIntegerSchema.nullish(),
  accepted_count: decodedIntegerSchema.nullish(),
  milestones: z.array(
    z.object({
      amount: decodedIntegerSchema,
      // Unit enum variants decode to a one-element array, e.g. ["Pending"].
      status: decodedEnumSchema,
      released_amount: decodedIntegerSchema.nullish(),
      delivered_at: decodedIntegerSchema.nullish(),
      due_at: decodedIntegerSchema.nullish(),
      funded: z.boolean().nullish(),
      spec_hash: z.unknown().optional(),
      deliverable: z.unknown().optional(),
      extension_seconds: decodedIntegerSchema.nullish(),
    }),
  ),
});

export interface EscrowStateFlags {
  pausedByAdmin: boolean;
  pausedByEmergency: boolean;
  cancelLocked: boolean;
}

const DEFAULT_ESCROW_STATE_FLAGS: EscrowStateFlags = {
  pausedByAdmin: false,
  pausedByEmergency: false,
  cancelLocked: false,
};

function parseEscrowStateFlags(value: unknown): EscrowStateFlags {
  if (!value || typeof value !== "object") return { ...DEFAULT_ESCROW_STATE_FLAGS };
  const obj = value as Record<string, unknown>;
  const pickBool = (...keys: string[]): boolean => {
    for (const key of keys) {
      const v = obj[key];
      if (typeof v === "boolean") return v;
      // Some decoders may represent enums/flags as tagged objects; handle common case.
      if (v && typeof v === "object" && "tag" in (v as Record<string, unknown>)) {
        const tag = String((v as Record<string, unknown>).tag).toLowerCase();
        if (tag === "true") return true;
        if (tag === "false") return false;
      }
    }
    return false;
  };

  // The contract's EscrowState nests these as `paused.{admin,emergency}` and
  // `cancel.locked`; the flat names are accepted too.
  const nested = (key: string): Record<string, unknown> => {
    const v = obj[key];
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  };
  const paused = nested("paused");
  const cancel = nested("cancel");

  return {
    pausedByAdmin:
      paused.admin === true || pickBool("pausedByAdmin", "paused_by_admin", "admin_paused"),
    pausedByEmergency:
      paused.emergency === true ||
      pickBool("pausedByEmergency", "paused_by_emergency", "emergency_paused"),
    cancelLocked:
      cancel.locked === true ||
      pickBool("cancelLocked", "cancel_locked", "cancellation_locked", "is_cancel_locked"),
  };
}

/** Decode the pause/cancel-lock flags from an already simulated get_escrow_state result. */
export function escrowStateFlagsFromResult(result: { result?: { retval?: unknown } }): EscrowStateFlags {
  const retval = result.result?.retval;
  if (!retval) return { ...DEFAULT_ESCROW_STATE_FLAGS };
  return parseEscrowStateFlags(scValToNative(retval as Parameters<typeof scValToNative>[0]));
}

export const parseJobFromResult = (result: { result?: { retval?: unknown } }, contractId: string) => {
  if (!("result" in result) || !result.result?.retval) return null;

  // retval is an xdr.ScVal. get_escrow_state returns EscrowState { job,
  // milestone_timing, ... } (#1158); accept the legacy get_job Job shape too.
  const native = scValToNative(result.result.retval as Parameters<typeof scValToNative>[0]);
  const stateObj =
    native && typeof native === "object" && "job" in (native as Record<string, unknown>)
      ? (native as Record<string, unknown>)
      : null;
  const jobNative = stateObj ? stateObj.job : native;
  const timing =
    stateObj && Array.isArray(stateObj.milestone_timing)
      ? (stateObj.milestone_timing as unknown[])
      : null;

  const parsed = decodedJobSchema.safeParse(jobNative);
  if (!parsed.success) {
    logger.warn("job state returned an unexpected shape", {
      contractId,
      issuePaths: parsed.error.issues.map((issue) => issue.path.join(".") || "_root"),
    });
    throw new Error("unexpected job state retval shape");
  }
  const job = parsed.data;

  return {
    id: contractId,
    client: job.client,
    freelancer: job.freelancer,
    arbiter: job.arbiter,
    token: job.token,
    fundingMode: job.funding_mode ?? null,
    funded: job.funded ?? null,
    fundedAt: job.funded_at == null ? null : Number(job.funded_at) * 1000,
    acceptedCount: job.accepted_count == null ? null : Number(job.accepted_count),
    milestones: job.milestones.map((m, i): ParsedMilestone => {
      const t = timing?.[i] as unknown;
      const tObj = t && typeof t === "object" ? (t as Record<string, unknown>) : null;
      const ext =
        (tObj?.extension_seconds ?? tObj?.extensionSeconds) ??
        (typeof t === "bigint" || typeof t === "number" ? t : undefined) ??
        m.extension_seconds;
      return {
        index: i,
        amount: String(m.amount),
        releasedAmount: m.released_amount == null ? null : String(m.released_amount),
        status: m.status,
        deliveredAt: m.delivered_at == null ? null : Number(m.delivered_at),
        dueAt: m.due_at == null ? null : Number(m.due_at),
        funded: m.funded ?? null,
        specHash: hashToHex(m.spec_hash),
        deliverable: hashToHex(m.deliverable),
        extensionSeconds: ext == null ? 0 : Number(ext),
      };
    }),
    autoReleaseSeconds:
      job.auto_release_seconds == null ? null : Number(job.auto_release_seconds),
    ...DEFAULT_ESCROW_STATE_FLAGS,
  };
};

/**
 * One milestone as returned by GET /api/jobs/:contractId (#863). Fields the
 * contract did not report are null (#1081).
 */
export interface ParsedMilestone {
  index: number;
  amount: string;
  releasedAmount: string | null;
  status: string;
  /** Ledger timestamp (seconds) of delivery; 0 when not delivered. */
  deliveredAt: number | null;
  /** Ledger timestamp (seconds) deadline, or null when unset. */
  dueAt: number | null;
  funded: boolean | null;
  /** Lowercase hex, or null when unset / all zeroes. */
  specHash: string | null;
  deliverable: string | null;
  /** Seconds the client extended this milestone's auto-release deadline (0 when none). */
  extensionSeconds: number;
}

/** Shape cached by the job-state cache and returned by get-job (#863). */
export type ParsedJob = NonNullable<ReturnType<typeof parseJobFromResult>>;

/**
 * Encode a decoded BytesN value as lowercase hex. Missing values and
 * all-zero hashes (the contract's "unset" sentinel) become null (#863).
 */
export function hashToHex(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const bytes =
    value instanceof Uint8Array
      ? value
      : typeof value === "string" && /^[0-9a-fA-F]*$/.test(value)
        ? Buffer.from(value, "hex")
        : null;
  if (!bytes || bytes.length === 0 || bytes.every((b) => b === 0)) return null;
  return Buffer.from(bytes).toString("hex");
}

/**
 * Convert a value produced by `scValToNative` into a JSON-safe structure
 * where all numeric amounts are returned as decimal strings (#719).
 * Handles Maps (contract return values), Arrays, bigints, and primitives.
 */
export function convertScValToNativeStrings(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" || typeof value === "string" || typeof value === "boolean")
    return value;
  if (Array.isArray(value)) return value.map(convertScValToNativeStrings);
  if (value instanceof Map) {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of value) {
      obj[String(k)] = convertScValToNativeStrings(v);
    }
    return obj;
  }
  if (typeof value === "object") {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      obj[k] = convertScValToNativeStrings(v);
    }
    return obj;
  }
  return value;
}


export {
  Contract, Networks, TransactionBuilder, BASE_FEE, nativeToScVal, scValToNative, Address,
  getJobsByWallet, getEventsByContract, iterateEventsByContract, saveJobDraft, getJobDraftById,
  jobContractRateLimit, jobWhitelistRateLimit, whitelistUpdateRateLimit, partialReleaseRateLimit,
  buildTxRateLimit, timeRemainingRateLimit, createJobDraftRateLimit, claimAutoReleaseRateLimit,
  submitRateLimit,
  jobContractSecurityHeaders, createJobDraftSecurityHeaders,
  submitSecurityHeaders, timeRemainingSecurityHeaders,
  byWalletSecurityHeaders, partialReleaseSecurityHeaders,
  claimAutoReleaseSecurityHeaders,
  updateWhitelistSecurityHeaders, buildTxSecurityHeaders,
  sendError, sendSuccess, validate, validateWithFields, createJobDraftValidation,
  contractIdParamsSchema, whitelistParamsSchema, contractMilestoneParamsSchema,
  draftIdParamsSchema,
  buildTxBodySchema,
  submitBodySchema, partialReleaseBodySchema, claimAutoReleaseBodySchema, byWalletParamsSchema,
  byWalletQuerySchema, createJobDraftBodySchema, createJobDraftLegacyBodySchema,
  whitelistUpdateBodySchema, whitelistUpdateRequestSchema, feePreviewQuerySchema,
  historyQuerySchema, logger, isValidStellarContractId, randomUUID,
};
export type {
  Request, Response, NextFunction, RequestWithValidatedQuery, ByWalletQuery,
  CreateJobDraftBody, CreateJobDraftLegacyBody, UpdateWhitelistBody, WhitelistUpdateBody,
  WhitelistUpdateRequestBody, FeePreviewQuery,
};
