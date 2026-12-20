import type { NextFunction, Request, Response } from "express";
import { config } from "../config.js";
import logger from "../utils/logger.js";
import { maskAddress } from "../utils/log-redaction.js";

/** Mask full Stellar addresses in a URL before logging (they would link IP to wallet). */
const maskAddressesInPath = (url: string): string =>
  url.replace(/[GC][A-Z2-7]{55}/g, (addr) => maskAddress(addr));

/** Matches the versioned prefix: /api/v1, /api/v1/..., /api/v1?... (case-insensitive) */
const VERSIONED_PATH = /^\/api\/v1(?:[/?]|$)/i;

/**
 * Whether `url` is on the versioned /api/v1/* path, independent of whether
 * `legacyApiDeprecation` has run (#1124). Route handlers that need this
 * before/without going through `req.isLegacyApi` should call this directly
 * rather than keeping their own copy of the regex, which previously drifted
 * (one copy ended up case-sensitive).
 */
export function isVersionedPath(url: string): boolean {
  return VERSIONED_PATH.test(url);
}

let legacyRequestCount = 0;

/** Current count of requests received on unversioned legacy /api/* endpoints (#929). */
export function getLegacyRequestCount(): number {
  return legacyRequestCount;
}

/** Resets the legacy request counter (for testing). */
export function resetLegacyRequestCount(): void {
  legacyRequestCount = 0;
}

export type LegacyApiRequest = Request & {
  isLegacyApi?: boolean;
  legacyRequestCount?: number;
};

/**
 * Marks requests to the legacy unversioned /api/* paths as deprecated (#697, #929).
 *
 * Every router is mounted at both /api/v1/* and /api/*; the legacy mount keeps
 * existing clients working while the `Deprecation`, `Link` (successor-version),
 * and `Sunset` headers tell them to migrate.
 */
export function legacyApiDeprecation(req: Request, res: Response, next: NextFunction): void {
  if (!VERSIONED_PATH.test(req.originalUrl)) {
    legacyRequestCount++;
    const legacyReq = req as LegacyApiRequest;
    legacyReq.isLegacyApi = true;
    legacyReq.legacyRequestCount = legacyRequestCount;

    res.setHeader("Deprecation", "true");

    const successorPath = req.originalUrl.replace(/^\/api(?=\/|\?|$)/i, "/api/v1");
    res.setHeader("Link", `<${successorPath}>; rel="successor-version"`);

    const sunset = config.legacyApiSunset;
    if (sunset) {
      res.setHeader("Sunset", sunset);
    }

    logger.info("Legacy unversioned API request", {
      isLegacyApi: true,
      legacyRequestCount,
      path: maskAddressesInPath(req.originalUrl),
      successor: maskAddressesInPath(successorPath),
    });
  }
  next();
}
