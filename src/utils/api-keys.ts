import { createHash, timingSafeEqual } from "crypto";
import type { Request } from "express";

export function configuredApiKeys(
  pluralEnvName: string,
  singularEnvName: string,
): string[] {
  const candidates = [process.env[pluralEnvName], process.env[singularEnvName]];
  const configured = candidates.find((value) => value !== undefined && value.trim() !== "");
  return configured
    ?.split(",")
    .map((key) => key.trim())
    .filter(Boolean) ?? [];
}

export function hasConfiguredApiKeys(
  pluralEnvName: string,
  singularEnvName: string,
): boolean {
  return configuredApiKeys(pluralEnvName, singularEnvName).length > 0;
}

export function getProvidedApiKey(req: Request): string | undefined {
  const headerKey = req.headers["x-api-key"];
  const apiKey = Array.isArray(headerKey) ? headerKey[0] : headerKey;
  if (apiKey && apiKey.trim() !== "") return apiKey.trim();

  const auth = req.headers.authorization;
  const authValue = Array.isArray(auth) ? auth[0] : auth;
  const match = authValue?.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : undefined;
}

export function matchingApiKeyIndex(
  providedKey: string | undefined,
  expectedKeys: string[],
): number | undefined {
  if (providedKey === undefined) return undefined;

  const providedDigest = createHash("sha256").update(providedKey).digest();
  let matchedIndex: number | undefined;

  expectedKeys.forEach((expectedKey, index) => {
    const expectedDigest = createHash("sha256").update(expectedKey).digest();
    if (timingSafeEqual(providedDigest, expectedDigest) && matchedIndex === undefined) {
      matchedIndex = index;
    }
  });

  return matchedIndex;
}