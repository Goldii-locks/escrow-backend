import { createHash, timingSafeEqual } from "crypto";
import type { Request } from "express";

export function configuredApiKeys(
  pluralEnvName: string,
  singularEnvName: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const candidates = [env[pluralEnvName], env[singularEnvName]];
  const configured = candidates.find((value) => value !== undefined && value.trim() !== "");
  return configured
    ?.split(",")
    .map((key) => key.trim())
    .filter(Boolean) ?? [];
}

export function hasConfiguredApiKeys(
  env: NodeJS.ProcessEnv,
  pluralEnvName: string,
  singularEnvName: string,
): boolean {
  return configuredApiKeys(pluralEnvName, singularEnvName, env).length > 0;
}

export function getProvidedApiKey(req: Request): string | undefined {
  const headerKey = req.header("x-api-key")?.trim();
  if (headerKey) return headerKey;

  const match = req.header("authorization")?.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || undefined;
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