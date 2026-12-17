/**
 * Resolve Express's "trust proxy" setting (#600).
 *
 * Production traffic arrives through one nginx hop, so without this every
 * request's req.ip is the nginx container address and all clients share one
 * rate-limit bucket. A hop count is used rather than `true`, which would let
 * clients spoof X-Forwarded-For.
 *
 * TRUST_PROXY_HOPS overrides the default: a non-negative integer, where 0
 * disables trust. Default is 1 in production and false otherwise.
 *
 * #1070: only plain decimal digits are accepted. Values like "0x2", "1e0",
 * "2.0", or "-1" are rejected so they cannot slip through Number()/
 * Number.isInteger() coercion.
 */

export function resolveTrustProxy(env: NodeJS.ProcessEnv = process.env): number | false {
  const raw = env.TRUST_PROXY_HOPS?.trim();
  if (raw) {
    // Require bare decimal digits before numeric conversion (#1070).
    // This rejects hex ("0x2"), scientific notation ("1e0"), floats ("2.0"),
    // and negative values ("-1") that Number() / Number.isInteger() would
    // otherwise silently accept.
    if (!/^\d+$/.test(raw)) {
      throw new Error(
        `Invalid numeric environment variable TRUST_PROXY_HOPS=${JSON.stringify(raw)}: ` +
          `expected an integer (default 1)`,
      );
    }
    const hops = Number(raw);
    return hops > 0 ? hops : false;
  }
  return env.NODE_ENV === "production" ? 1 : false;
}
