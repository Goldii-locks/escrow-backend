import logger from "./logger.js";
import { config } from "../config.js";

/**
 * Inclusion fee for every transaction the backend builds (#681).
 *
 * - `INCLUSION_FEE_STRATEGY=fixed` (default): `INCLUSION_FEE_STROOPS`,
 *   falling back to the SDK's `BASE_FEE` (100 stroops).
 * - `INCLUSION_FEE_STRATEGY=feeStats`: the p90 Soroban inclusion fee from
 *   `getFeeStats()`, cached briefly, never below the fixed fee and never above
 *   `MAX_INCLUSION_FEE_STROOPS`. Any RPC failure falls back to the fixed fee
 *   so building a transaction never fails because fee stats were unavailable.
 *
 * Settings are read from config (which reads process.env live) so they can be
 * changed without a restart and are validated at startup (#1119).
 */

export type InclusionFeeStrategy = "fixed" | "feeStats";

/** The slice of the Soroban RPC server this helper needs. */
export interface FeeStatsSource {
  getFeeStats(): Promise<{ sorobanInclusionFee: { p90: string } }>;
}

export function resolveInclusionFeeStrategy(): InclusionFeeStrategy {
  return config.inclusionFeeStrategy;
}

/** `INCLUSION_FEE_STROOPS`, or `BASE_FEE` (100) when unset. */
export function resolveFixedInclusionFee(): number {
  return config.inclusionFeeStroops;
}

/** Upper bound applied to fee-stats derived fees. */
export function resolveMaxInclusionFee(): number {
  return config.maxInclusionFeeStroops;
}

function resolveFeeStatsCacheTtlMs(): number {
  return config.feeStatsCacheTtlS * 1000;
}

let cachedFeeStats: { p90: number; expiresAt: number } | null = null;
let inFlightFeeStats: Promise<number> | null = null;

/** Clear the cached fee-stats value (used by tests). */
export function resetInclusionFeeCache(): void {
  cachedFeeStats = null;
  inFlightFeeStats = null;
}

/** p90 inclusion fee from RPC, cached for INCLUSION_FEE_CACHE_TTL_S. */
async function getP90InclusionFee(source: FeeStatsSource): Promise<number> {
  if (cachedFeeStats && Date.now() < cachedFeeStats.expiresAt) {
    return cachedFeeStats.p90;
  }
  if (!inFlightFeeStats) {
    inFlightFeeStats = (async () => {
      const stats = await source.getFeeStats();
      const p90 = Number(stats?.sorobanInclusionFee?.p90);
      if (!Number.isFinite(p90) || p90 < 0) {
        throw new Error(`Invalid sorobanInclusionFee.p90: ${stats?.sorobanInclusionFee?.p90}`);
      }
      cachedFeeStats = { p90, expiresAt: Date.now() + resolveFeeStatsCacheTtlMs() };
      return p90;
    })().finally(() => {
      inFlightFeeStats = null;
    });
  }
  return inFlightFeeStats;
}

/**
 * Inclusion fee (stroops, as the decimal string TransactionBuilder expects)
 * for a transaction built now.
 */
export async function getInclusionFee(source: FeeStatsSource): Promise<string> {
  const fixedFee = resolveFixedInclusionFee();
  if (resolveInclusionFeeStrategy() !== "feeStats") return String(fixedFee);

  try {
    const p90 = await getP90InclusionFee(source);
    const fee = Math.min(Math.max(Math.ceil(p90), fixedFee), resolveMaxInclusionFee());
    return String(fee);
  } catch (err) {
    logger.warn("Fee stats unavailable – using fixed inclusion fee", {
      fixedFee,
      error: err instanceof Error ? err.message : String(err),
    });
    return String(fixedFee);
  }
}
