// Simulation error helpers (#83) live in utils/soroban-call.ts (#620).
export { classifySimError, SimError } from "../../utils/soroban-call.js";

// ---------------------------------------------------------------------------
// Submit error helper  – maps sendTransaction / XDR errors to HTTP statuses
// ---------------------------------------------------------------------------

export type Classified = { status: number; message: string };

const UNAUTHORIZED: Classified = {
  status: 401,
  message: "Unauthorized: invalid signature or wrong network",
};
const NOT_FOUND: Classified = {
  status: 404,
  message: "Account or contract not found on network",
};
const REJECTED: Classified = { status: 422, message: "Transaction rejected by network" };
const MALFORMED: Classified = { status: 400, message: "Malformed transaction XDR" };

/**
 * Structured Stellar result codes, in either the Horizon spelling
 * (`tx_bad_auth`) or the XDR one (`txBadAuth`). They state the real cause, so
 * they are checked before any free-text heuristic (#1072).
 */
const RESULT_CODE_RULES: ReadonlyArray<readonly [RegExp, Classified]> = [
  [/\b(?:tx|op)_?bad_?auth(?:_?extra)?\b/i, UNAUTHORIZED],
  [/\btx_?no_?(?:source_?)?account\b/i, NOT_FOUND],
  [/\btx_?malformed\b/i, MALFORMED],
  [
    /\btx_?(?:bad_?seq|too_?early|too_?late|missing_?operation|insufficient_?(?:balance|fee))\b/i,
    REJECTED,
  ],
];

/**
 * HTTP statuses only count in an explicit HTTP context ("HTTP 401",
 * "status code 404", `"status":401`). Bare digits also occur in transaction
 * hashes, ledger numbers and XDR fragments (#1072).
 */
const HTTP_401 = /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:[\s_]?code)?)["']?\s*[:=]?\s*401\b/i;
const HTTP_404 = /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:[\s_]?code)?)["']?\s*[:=]?\s*404\b/i;

export function classifySubmitError(rawError: string): Classified {
  // 504 – upstream RPC stalled or timed out (#691)
  if (/timeout|ETIMEDOUT|ECONNRESET|socket hang up|request timeout|connect timeout/i.test(rawError)) {
    return { status: 504, message: "Upstream RPC timeout" };
  }

  for (const [pattern, classified] of RESULT_CODE_RULES) {
    if (pattern.test(rawError)) return classified;
  }

  // 401 – authentication / signature / authorization failures
  if (
    /unauthorized/i.test(rawError) ||
    HTTP_401.test(rawError) ||
    /BAD_AUTH|bad_auth|invalid.*signature|wrong.*network|wrong.*passphrase/i.test(rawError) ||
    /authentication.*(failed|required)|credentials/i.test(rawError)
  ) {
    return UNAUTHORIZED;
  }

  // 404 – account / contract not found on the network at submission time
  if (
    /not found|NotFound/i.test(rawError) ||
    HTTP_404.test(rawError) ||
    /missing account|account.*does not exist|contract not found/i.test(rawError) ||
    /no such (account|contract|data entry)/i.test(rawError) ||
    /NO_ACCOUNT/i.test(rawError)
  ) {
    return NOT_FOUND;
  }

  // 422 – well-formed transaction rejected at protocol / contract level
  const contractErrMatch = rawError.match(/contract error #(\d+)/i);
  if (contractErrMatch) {
    return {
      status: 422,
      message: `Contract execution reverted (error code ${contractErrMatch[1]})`,
    };
  }
  if (
    /revert|assert|panic|trap/i.test(rawError) ||
    /tx_?failed|op_(bad_auth|underfunded|no_trust|line_full|invalid)/i.test(rawError) ||
    /INSUFFICIENT_BALANCE|BAD_SEQ|TOO_EARLY|TOO_LATE|MISSING_OPERATION/i.test(rawError) ||
    /transaction.*(failed|rejected|invalid)/i.test(rawError)
  ) {
    return REJECTED;
  }

  // 400 – structural / malformed XDR issues that are definitively client errors
  if (
    /malformed|bad_request|bad xdr|invalid xdr|unparseable/i.test(rawError) ||
    /XDR.*pars/i.test(rawError)
  ) {
    return MALFORMED;
  }

  // 500 – everything else (network blips, timeouts, RPC 5xx, etc.)
  return { status: 500, message: "Internal server error" };
}

/**
 * Result code of a decoded `TransactionResult` in the network's usual
 * spelling: the SDK's `txBadSeq` variant becomes `tx_bad_seq`.
 */
function txResultCode(type: unknown): string | undefined {
  if (typeof type !== "string" || !/^tx[A-Z]/.test(type)) return undefined;
  return type.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/**
 * Classify the `errorResult` of an RPC submission that resolved with
 * `status: "ERROR"` (#1090). The network answered, so a result that matches no
 * specific mapping is a 422 rejection, never a 500.
 */
export function classifyRejectedSubmit(
  errorResult: unknown,
): Classified & { errorCode?: string } {
  const result = (errorResult as { result?: { type?: unknown } } | null | undefined)?.result;
  const errorCode = txResultCode(result?.type);
  // Match on the result only: digits in sibling fields such as the fee
  // charged could otherwise be mistaken for a 401 or 404.
  const detail =
    typeof errorResult === "string"
      ? errorResult
      : `${errorCode ?? ""} ${JSON.stringify(result ?? null)}`;
  const classified = classifySubmitError(detail);
  return {
    ...(classified.status === 500
      ? { status: 422, message: "Transaction rejected by network" }
      : classified),
    ...(errorCode !== undefined && { errorCode }),
  };
}
