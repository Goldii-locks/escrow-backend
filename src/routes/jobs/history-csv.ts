import { Router } from "express";
import type { Request, Response } from "express";
import { setImmediate as setImmediatePromise } from "node:timers/promises";
import {
  iterateEventsByContract,
  jobContractSecurityHeaders,
  jobContractRateLimit,
  validate,
  contractIdParamsSchema,
  sendError,
  logger,
  truncateForLog,
} from "./shared.js";
import { getDb } from "../../indexer/db.js";
import { requireKnownContract } from "../../middleware/known-contract.js";
import { formatRowToCsv } from "../../utils/csv-serializer.js";
import {
  getCachedTokenDecimals,
  resolveTokenMetadata,
  formatWithDecimals,
} from "../../utils/token-metadata.js";

const router = Router();
const CSV_YIELD_INTERVAL = 500;

function waitForDrainOrClose(res: Response): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onClose);
      res.off("error", onError);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    res.once("drain", onDrain);
    res.once("close", onClose);
    res.once("error", onError);
  });
}

function resolveJobToken(contractId: string): string | null {
  const row = getDb()
    .prepare(
      `SELECT data_json FROM events
       WHERE contract_id = ? AND json_extract(data_json, '$.token') IS NOT NULL
       ORDER BY ledger_sequence ASC, id ASC
       LIMIT 1`,
    )
    .get(contractId) as { data_json: string } | undefined;
  if (!row) return null;
  try {
    const token = (JSON.parse(row.data_json) as { token?: unknown }).token;
    return typeof token === "string" && token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

function extractAmount(data: Record<string, unknown>): string {
  for (const key of ["amount", "total_amount", "amount_released", "value"]) {
    const v = data[key];
    if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return v.trim();
    if (typeof v === "number" && Number.isInteger(v)) return String(v);
    if (typeof v === "bigint") return v.toString();
  }
  return "";
}

function extractMilestoneIndex(data: Record<string, unknown>): string {
  for (const key of ["milestone_index", "milestoneIndex", "index"]) {
    const v = data[key];
    if (typeof v === "number" && Number.isInteger(v)) return String(v);
    if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return v.trim();
  }
  return "";
}

function extractParty(data: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const v = data[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return "";
}


router.get(
  "/:contractId/history.csv",
  jobContractSecurityHeaders,
  jobContractRateLimit,
  validate(contractIdParamsSchema, "params", (req) =>
    logger.warn("Invalid contractId provided", { contractId: truncateForLog(req.params.contractId) }),
  ),
  requireKnownContract(),
  async (req: Request, res: Response) => {
    const contractId = req.params.contractId as string;
    let clientDisconnected = false;
    res.on("close", () => {
      if (!res.writableEnded) clientDisconnected = true;
    });

    const write = async (chunk: string) => {
      if (clientDisconnected) return;
      if (!res.write(chunk) && !clientDisconnected) {
        await waitForDrainOrClose(res);
      }
    };

    try {
      const token = resolveJobToken(contractId);
      let decimals = token ? getCachedTokenDecimals(token) : null;
      if (token && decimals == null) {
        try {
          decimals = (await resolveTokenMetadata(token)).decimals;
        } catch {
          decimals = null;
        }
      }

      if (clientDisconnected) return;
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${contractId}-history.csv"`,
      );

      const header = formatRowToCsv([
        "ledger",
        "timestamp_utc",
        "event_type",
        "milestone_index",
        "amount",
        "amount_display",
        "from",
        "to",
        "tx_hash",
      ]);
      await write(`${header}\n`);
      if (clientDisconnected) return;

      let rowCount = 0;
      for (const row of iterateEventsByContract(contractId)) {
        if (clientDisconnected) break;
        let data: Record<string, unknown> = {};
        try {
          data = JSON.parse(row.data_json) as Record<string, unknown>;
        } catch {
          data = {};
        }
        const rawAmount = extractAmount(data);
        let amountDisplay = "";
        if (rawAmount !== "" && decimals != null) {
          try {
            amountDisplay = formatWithDecimals(BigInt(rawAmount), decimals, false);
          } catch {
            amountDisplay = "";
          }
        }
        const ts = row.timestamp
          ? new Date(Number(row.timestamp) * 1000).toISOString()
          : "";
        const txHash = row.tx_hash ?? row.txHash ?? "";
        const line = formatRowToCsv([
          row.ledger_sequence,
          ts,
          row.event_type,
          extractMilestoneIndex(data),
          rawAmount,
          amountDisplay,
          extractParty(data, ["from", "sender", "client", "caller"]),
          extractParty(data, ["to", "recipient", "freelancer", "arbiter"]),
          txHash,
        ]);
        await write(`${line}\n`);
        if (clientDisconnected) break;

        if (++rowCount % CSV_YIELD_INTERVAL === 0) {
          await setImmediatePromise();
          if (clientDisconnected) break;
        }
      }
      if (!clientDisconnected) res.end();
    } catch (err) {
      logger.error("Failed to export job history CSV", {
        contractId,
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) {
        sendError(res, 500, "Internal server error");
      } else {
        // Headers already sent: destroying the socket causes the client to
        // receive a connection error rather than a silent truncated 200, so
        // it cannot mistake a partial file for a complete export (#1115).
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    }
  },
);

export default router;
