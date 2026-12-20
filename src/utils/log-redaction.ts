import { createHash } from "crypto";
import type { Request } from "express";
import type { ZodError } from "zod";

/**
 * Privacy-first log metadata (#680).
 *
 * Request bodies carry wallet addresses, amounts and signed transaction
 * envelopes. A signed XDR in a log is a replayable transaction for anyone
 * with log access, so validation failures record only the shape of what was
 * rejected, never the values.
 */

/** Hex characters of the SHA-256 digest kept as an XDR fingerprint. */
const XDR_HASH_PREFIX_LENGTH = 12;

export interface RejectedBodyLogMeta {
  /** Top-level keys present in the body (names only, no values). */
  bodyKeys: string[];
  /** Size of the JSON-serialised body in bytes. */
  bodyBytes: number;
  /** Dotted Zod issue paths, e.g. `["amount", "milestones.0.amount"]`. */
  issuePaths: string[];
}

function byteLength(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? 0 : Buffer.byteLength(json, "utf8");
  } catch {
    return 0;
  }
}

/** Unique dotted Zod issue paths; `_root` for issues without a path. */
function issuePathsOf(error?: ZodError): string[] {
  return error
    ? [...new Set(error.issues.map((issue) => issue.path.join(".") || "_root"))]
    : [];
}

/** Shape-only description of a rejected request body. */
export function describeRejectedBody(
  body: unknown,
  error?: ZodError,
): RejectedBodyLogMeta {
  const bodyKeys =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? Object.keys(body as Record<string, unknown>)
      : [];
  return { bodyKeys, bodyBytes: byteLength(body), issuePaths: issuePathsOf(error) };
}

/** `describeRejectedBody` for an Express request. */
export function rejectedRequestLogMeta(req: Request, error?: ZodError): RejectedBodyLogMeta {
  return describeRejectedBody(req.body, error);
}

export interface XdrLogMeta {
  xdrLength?: number;
  /** First 12 hex chars of SHA-256(xdr): enough to correlate, not to replay. */
  xdrSha256Prefix?: string;
}

/** Correlatable fingerprint of a (signed) XDR string that never includes it. */
export function xdrLogMeta(xdr: unknown): XdrLogMeta {
  if (typeof xdr !== "string") return {};
  return {
    xdrLength: xdr.length,
    xdrSha256Prefix: createHash("sha256")
      .update(xdr)
      .digest("hex")
      .slice(0, XDR_HASH_PREFIX_LENGTH),
  };
}

/**
 * Truncate a Stellar address to `GABC…WXYZ` for info-level logs.
 *
 * Full addresses must never appear at `info` (the production log level)
 * because the HTTP request logger records the caller's IP on every request,
 * so logging the full address alongside it builds a durable IP↔wallet map.
 * Four leading + four trailing characters are enough for same-session
 * correlation without exposing the complete key.
 *
 * Pass the raw value to `logger.debug` wherever the full address is needed
 * for post-incident debugging.
 */
export function maskAddress(address: string | undefined | null): string {
  if (!address || address.length < 10) return address ?? "";
  return `${address.slice(0, 4)}\u2026${address.slice(-4)}`;
}

/**
 * Mask an email address for logs: keep the first local-part character and
 * the full domain, e.g. `client@example.com` -> `c***@example.com` (#1123).
 *
 * A failed send logs one line per message, so without this a mail outage
 * would otherwise write every recipient's full address (and, via the
 * subject, the contract/milestone) straight into the container log driver.
 */
export function maskEmail(email: string | undefined | null): string {
  if (!email) return email ?? "";
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

/** Stand-in for a URL that cannot be parsed, and so cannot be safely trimmed. */
const INVALID_URL_PLACEHOLDER = "[invalid-url]";

/**
 * Reduce a URL to scheme, host and port for logs, errors and alerts (#1074).
 *
 * RPC providers commonly embed the API key in the path, the query string or
 * the userinfo, so none of those are kept. Unparseable input is replaced
 * entirely, because there is no telling which part of it is the secret.
 */
export function redactUrl(url: string): string {
  try {
    const { protocol, host } = new URL(url);
    return host ? `${protocol}//${host}` : INVALID_URL_PLACEHOLDER;
  } catch {
    return INVALID_URL_PLACEHOLDER;
  }
}

/**
 * Apply `redactUrl` to every URL inside free text, e.g. a transport error
 * message that quotes the endpoint it failed to reach (#1074).
 */
export function redactUrlsInText(text: string): string {
  return text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (match) => {
    const punctuation = /[),.;:\]]+$/.exec(match)?.[0] ?? "";
    return redactUrl(match.slice(0, match.length - punctuation.length)) + punctuation;
  });
}

/** Hex chars kept from a webhook URL fingerprint. */
const WEBHOOK_URL_FINGERPRINT_LENGTH = 8;

/**
 * Redact a stored webhook URL for admin/listing responses and logs.
 *
 * Many receivers (e.g. chat/automation webhooks) carry the secret in the path,
 * so only scheme and host are preserved. The path/query/fragment are replaced
 * with a short fingerprint derived from the full URL so operators can still
 * distinguish subscriptions on the same host without seeing the secret.
 */
export function redactWebhookUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.host) return INVALID_URL_PLACEHOLDER;
    const fingerprint = createHash("sha256")
      .update(parsed.toString())
      .digest("hex")
      .slice(0, WEBHOOK_URL_FINGERPRINT_LENGTH);
    return `${parsed.protocol}//${parsed.host}/…${fingerprint}`;
  } catch {
    return INVALID_URL_PLACEHOLDER;
  }
}

/** Max characters of an untrusted, unvalidated value kept in a log line. */
const UNTRUSTED_LOG_PREFIX_LENGTH = 8;

/**
 * Shorten a possibly attacker-controlled value (e.g. a path param that
 * failed validation) before logging it (#866).
 */
export function truncateForLog(value: unknown): string {
  const str = typeof value === "string" ? value : String(value ?? "");
  return str.length > UNTRUSTED_LOG_PREFIX_LENGTH
    ? `${str.slice(0, UNTRUSTED_LOG_PREFIX_LENGTH)}\u2026`
    : str;
}

/** Max query parameter names kept in a log line. */
const MAX_LOGGED_QUERY_KEYS = 5;

/**
 * Bounded description of a rejected query string (#1082). Values are never
 * logged. Parameter names are caller-controlled as well, so their number and
 * length are capped; `issuePaths` comes from our schema and names the
 * parameters that failed.
 */
export function rejectedQueryLogMeta(
  req: Request,
  error?: ZodError,
): { queryKeys: string[]; queryKeyCount: number; issuePaths: string[] } {
  const keys = Object.keys(req.query);
  return {
    queryKeys: keys.slice(0, MAX_LOGGED_QUERY_KEYS).map(truncateForLog),
    queryKeyCount: keys.length,
    issuePaths: issuePathsOf(error),
  };
}
