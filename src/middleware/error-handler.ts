import type { NextFunction, Request, Response } from "express";
import logger from "../utils/logger.js";
import { captureError } from "../utils/error-reporting.js";
import { maskAddress } from "../utils/log-redaction.js";

const BODY_PARSER_MESSAGES: Record<string, string> = {
  "entity.parse.failed": "Malformed JSON body",
  "entity.too.large": "Payload too large",
};

/** Mask account addresses in a path: logged with the caller's IP they identify wallets (#866). */
const maskAccounts = (path: string): string =>
  path.replace(/G[A-Z2-7]{55}/g, (address) => maskAddress(address));

/**
 * Attach details about the current request to any error it raises: they are
 * added to globalErrorHandler's log line and error report (#1086). Values are
 * logged as given, so mask wallet addresses first.
 */
export function setErrorContext(res: Response, context: Record<string, unknown>): void {
  res.locals.errorContext = context;
}

/**
 * Global error handler (#603). Client errors raised by body-parser (malformed
 * JSON, oversized payloads) keep their 4xx status with a fixed message and are
 * logged at warn; anything else is a 500 with no detail, to avoid leaking
 * stack traces.
 */
export function globalErrorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const e = (err ?? {}) as { status?: unknown; statusCode?: unknown; type?: unknown };
  const status = typeof e.status === "number" ? e.status : e.statusCode;

  if (
    typeof status === "number" &&
    status >= 400 &&
    status <= 499 &&
    typeof e.type === "string" &&
    e.type.startsWith("entity.")
  ) {
    const error = BODY_PARSER_MESSAGES[e.type] ?? "Invalid request body";
    logger.warn("Rejected request body", { type: e.type, status, path: req.path });
    res.status(status).json({ success: false, error });
    return;
  }

  const message = err instanceof Error ? err.message : String(err);
  const context = res.locals?.errorContext as Record<string, unknown> | undefined;
  logger.error("Unhandled error", { ...context, error: message, path: maskAccounts(req.path ?? "") });
  captureError(err, {
    requestId: req.id,
    method: req.method,
    url: maskAccounts(req.originalUrl ?? ""),
    headers: req.headers,
    body: req.body,
    tags: { source: "globalErrorHandler" },
    ...(context && { extra: context }),
  });
  res.status(500).json({ success: false, error: "Internal server error" });
}
