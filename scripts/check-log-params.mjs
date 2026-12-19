#!/usr/bin/env node
/**
 * CI guard: no logger call in src/routes may pass req.params, req.query, or
 * a raw path/query value directly (#1116).
 *
 * Usage: node scripts/check-log-params.mjs
 * Exit 0 → clean; exit 1 → violations found (prints each offending line).
 *
 * Safe patterns (these are allowed):
 *   truncateForLog(req.params.xxx)
 *   rejectedQueryLogMeta(req, error)
 *   Object.keys(req.query)         — shape only, no values
 */

import { readFileSync, readdirSync, statSync } from "fs";
import { join, relative } from "path";
import { fileURLToPath } from "url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(__dirname, "..");
const ROUTES_DIR = join(ROOT, "src", "routes");

function walkFiles(dir, results = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walkFiles(full, results);
    } else if (full.endsWith(".ts") && !full.endsWith(".test.ts")) {
      results.push(full);
    }
  }
  return results;
}

/**
 * Returns true when a logger-call line contains a raw req.params or req.query
 * reference that is NOT already wrapped in an approved safe helper.
 *
 * We look for:  req.params  or  req.query
 * and reject lines where those tokens appear directly as a value (i.e. NOT
 * wrapped inside truncateForLog(…) or rejectedQueryLogMeta(…) or
 * Object.keys(…)).
 */
function isViolation(line) {
  // Must be a logger call
  if (!/logger\s*\.\s*\w+\s*\(/.test(line)) return false;

  // Check for raw req.params (not inside a safe wrapper)
  if (/\breq\.params\b/.test(line)) {
    // Allow if every req.params occurrence is inside truncateForLog(...)
    // Simple check: if the line has req.params but NOT truncateForLog, flag it.
    if (!/\btruncateForLog\s*\(/.test(line)) return true;
    // Also flag if req.params appears as a bare object reference
    // e.g.:  { params: req.params }  (the whole object, not a field)
    if (/\breq\.params\s*[},]/.test(line)) return true;
  }

  // Check for raw req.query (not inside a safe wrapper)
  if (/\breq\.query\b/.test(line)) {
    if (
      !/\brejectedQueryLogMeta\s*\(/.test(line) &&
      !/\bObject\.keys\s*\(\s*req\.query\s*\)/.test(line) &&
      !/\btruncateForLog\s*\(/.test(line)
    ) {
      return true;
    }
  }

  return false;
}

let violations = 0;
for (const file of walkFiles(ROUTES_DIR)) {
  const lines = readFileSync(file, "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isViolation(line)) {
      const rel = relative(ROOT, file);
      console.error(
        `${rel}:${i + 1}: raw req.params/req.query passed to logger — use truncateForLog or rejectedQueryLogMeta\n  ${line.trim()}`,
      );
      violations++;
    }
  }
}

if (violations > 0) {
  console.error(
    `\n${violations} violation(s) found. Use truncateForLog(req.params.<field>) or rejectedQueryLogMeta(req, error) instead.`,
  );
  process.exit(1);
} else {
  console.log("check-log-params: OK — no raw req.params/req.query in logger calls.");
  process.exit(0);
}
