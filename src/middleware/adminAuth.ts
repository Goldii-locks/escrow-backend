import type { Request, Response, NextFunction } from "express";
import { configuredApiKeys, getProvidedApiKey, matchingApiKeyIndex } from "../utils/api-keys.js";
import logger from "../utils/logger.js";
import { logRejectedApiKey } from "../utils/auth-rejection-log.js";

export type AdminRequest = Request & {
  adminKeyIndex?: number;
};

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const expectedKeys = configuredApiKeys("ADMIN_API_KEYS", "ADMIN_API_KEY");
  const providedKey = getProvidedApiKey(req);
  if (expectedKeys.length === 0) {
    logRejectedApiKey(req, "admin", providedKey ? "invalid" : "missing");
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }

  const keyIndex = matchingApiKeyIndex(providedKey, expectedKeys);
  if (keyIndex === undefined) {
    logRejectedApiKey(req, "admin", providedKey ? "invalid" : "missing");
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }

  (req as AdminRequest).adminKeyIndex = keyIndex;
  logger.info("Admin API key authenticated", { keyIndex, path: req.path });
  next();
}
