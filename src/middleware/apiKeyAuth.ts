import type { NextFunction, Request, Response } from "express";
import { configuredApiKeys, getProvidedApiKey, matchingApiKeyIndex } from "../utils/api-keys.js";
import { logRejectedApiKey } from "../utils/auth-rejection-log.js";

export function requireApiKey(req: Request, res: Response, next: NextFunction): void {
  const expectedKeys = configuredApiKeys("API_KEYS", "API_KEY");
  const providedKey = getProvidedApiKey(req);
  if (matchingApiKeyIndex(providedKey, expectedKeys) === undefined) {
    logRejectedApiKey(req, "api", providedKey ? "invalid" : "missing");
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }

  next();
}