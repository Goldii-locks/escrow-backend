import type { Request } from "express";
import logger from "./logger.js";

type AuthScope = "admin" | "api";
type RejectionReason = "missing" | "invalid";

const REJECTION_LOG_THROTTLE_MS = 60_000;
const lastRejectionLogAt = new Map<string, number>();

export function resetAuthRejectionLogThrottle(): void {
  lastRejectionLogAt.clear();
}

export function logRejectedApiKey(
  req: Request,
  scope: AuthScope,
  reason: RejectionReason,
): void {
  const ip = req.ip || "unknown";
  const key = `${scope}:${ip}`;
  const now = Date.now();
  const last = lastRejectionLogAt.get(key) ?? 0;
  if (now - last < REJECTION_LOG_THROTTLE_MS) return;
  lastRejectionLogAt.set(key, now);
  logger.warn("API key rejected", {
    scope,
    ip,
    path: req.path,
    reason,
  });
}
