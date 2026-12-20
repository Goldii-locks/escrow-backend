import { Router } from "express";
import type { Request, Response } from "express";
import { StrKey } from "@stellar/stellar-sdk";
import type { xdr } from "@stellar/stellar-sdk";
import {
  jobContractRateLimit,
  jobContractSecurityHeaders,
  sendError,
  sendSuccess,
  logger,
  server,
} from "./shared.js";
import { classifySimError } from "./errors.js";
import { txStatusCache } from "./caches.js";
import { safeCacheSet } from "../../utils/cache.js";
import type { ContractType } from "../../utils/contract-errors.js";
import { config } from "../../config.js";

const router = Router();

const TX_HASH_RE = /^[0-9a-fA-F]{64}$/;

export interface TxStatusPayload {
  status: "NOT_FOUND" | "SUCCESS" | "FAILED";
  ledger: number | null;
  createdAt: number | null;
  resultCode: string | null;
  /** Client-safe failure reason; present only for FAILED. */
  error?: string;
}

/** Nesting limit when searching an event's values for an error. */
const MAX_SCVAL_DEPTH = 12;

/** First contract error code (`ScError.sceContract`) in an ScVal tree. */
function scValErrorCode(value: xdr.ScVal, depth = 0): number | undefined {
  if (depth > MAX_SCVAL_DEPTH) return undefined;
  let children: xdr.ScVal[];
  switch (value.type) {
    case "scvError":
      return value.error.type === "sceContract" ? value.error.contractCode : undefined;
    case "scvVec":
      children = value.vec ?? [];
      break;
    case "scvMap":
      children = (value.map ?? []).flatMap((entry) => [entry.key, entry.val]);
      break;
    default:
      return undefined;
  }
  for (const child of children) {
    const code = scValErrorCode(child, depth + 1);
    if (code !== undefined) return code;
  }
  return undefined;
}

/**
 * First contract error in a failed transaction's diagnostic events (#1088).
 * Codes overlap between the escrow and factory contracts, so an error emitted
 * by the configured factory is looked up in the factory's table.
 */
function contractError(
  events: xdr.DiagnosticEvent[] = [],
): { code: number; contractType: ContractType } | undefined {
  for (const { event } of events) {
    const { topics, data } = event.body.v0;
    for (const value of [...topics, data]) {
      const code = scValErrorCode(value);
      if (code === undefined) continue;
      const emitter = event.contractId && StrKey.encodeContract(event.contractId.value);
      const isFactory = emitter !== null && emitter === config.factoryContractId;
      return { code, contractType: isFactory ? "factory" : "escrow" };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// GET /api/jobs/tx/:hash – status of a submitted transaction (#865)
// Terminal states (SUCCESS / FAILED) are cached briefly; NOT_FOUND never is,
// so clients polling a pending transaction always see fresh state.
// ---------------------------------------------------------------------------

router.get(
  "/tx/:hash",
  jobContractSecurityHeaders,
  jobContractRateLimit,
  async (req: Request, res: Response) => {
    const hash = String(req.params.hash);
    if (!TX_HASH_RE.test(hash)) {
      sendError(res, 400, "Invalid transaction hash: expected 64 hex characters");
      return;
    }
    const key = hash.toLowerCase();

    const cached = txStatusCache.get<TxStatusPayload>(key);
    if (cached !== undefined) {
      sendSuccess(res, cached);
      return;
    }

    try {
      const tx = await server.getTransaction(key);
      const status = String(tx.status) as TxStatusPayload["status"];

      if (status === "NOT_FOUND") {
        sendSuccess(res, { status, ledger: null, createdAt: null, resultCode: null });
        return;
      }

      const found = tx as unknown as {
        ledger?: number;
        createdAt?: number;
        resultXdr?: { result?: { type?: string } };
        diagnosticEventsXdr?: xdr.DiagnosticEvent[];
      };
      const resultCode = found.resultXdr?.result?.type ?? null;

      const payload: TxStatusPayload = {
        status,
        ledger: found.ledger ?? null,
        createdAt: found.createdAt ?? null,
        resultCode,
      };
      if (status === "FAILED") {
        const failure = contractError(found.diagnosticEventsXdr);
        payload.error =
          failure !== undefined
            ? classifySimError(`contract error #${failure.code}`, failure.contractType).message
            : "Transaction failed on-chain";
      }

      safeCacheSet(txStatusCache, key, payload);
      sendSuccess(res, payload);
    } catch (err: unknown) {
      const raw = err instanceof Error ? err.message : String(err);
      logger.error("Transaction status lookup failed", { hash: key, error: raw });
      const { status, message } = classifySimError(raw);
      sendError(res, status === 404 ? 500 : status, status === 404 ? "Internal server error" : message);
    }
  },
);
export default router;
