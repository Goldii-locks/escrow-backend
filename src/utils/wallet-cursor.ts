// ---------------------------------------------------------------------------
// Opaque cursor encoding for GET /api/jobs/by-wallet/:address (#1180)
// Kept dependency-free so db.ts can import it without pulling in Zod or the
// Stellar SDK.
// ---------------------------------------------------------------------------

interface WalletJobsCursor {
  latestLedger: number;
  contractId: string;
}

const BASE64_CURSOR_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

/**
 * Encode the last row's (latest_ledger, contract_id) as an opaque base64url
 * cursor for GET /api/jobs/by-wallet/:address (#1180).
 */
export function encodeWalletJobsCursor(
  latestLedger: number,
  contractId: string,
): string {
  return Buffer.from(
    JSON.stringify({ l: latestLedger, c: contractId }),
    "utf8",
  ).toString("base64url");
}

/**
 * Decode and validate an opaque by-wallet pagination cursor (#1180).
 * Accepts standard base64 or base64url encoding of `{ l, c }` or
 * `{ latestLedger, contractId }`. Returns null for any malformed input.
 */
export function decodeWalletJobsCursor(cursor: string): WalletJobsCursor | null {
  if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > 512) {
    return null;
  }
  if (!BASE64_CURSOR_RE.test(cursor)) {
    return null;
  }
  try {
    const normalized = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const raw = Buffer.from(padded, "base64").toString("utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const latestLedger = obj.l ?? obj.latestLedger;
    const contractId = obj.c ?? obj.contractId;
    if (
      typeof latestLedger !== "number" ||
      !Number.isSafeInteger(latestLedger) ||
      latestLedger < 0
    ) {
      return null;
    }
    if (
      typeof contractId !== "string" ||
      contractId.length === 0 ||
      contractId.length > 128
    ) {
      return null;
    }
    return { latestLedger, contractId };
  } catch {
    return null;
  }
}
