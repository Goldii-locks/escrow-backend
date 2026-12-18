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
 * Global error handler (#603). Client errors (any 4xx with a numeric status,
 * including body-parser and malformed-URI router errors) keep their status with
 * a fixed message and are logged at warn; anything else is a 500 with no detail.
 */
export function globalErrorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const e = (err ?? {}) as { status?: unknown; statusCode?: unknown; type?: unknown };
  const statusValue = typeof e.status === "number" ? e.status : e.statusCode;

  if (typeof statusValue === "number" && statusValue >= 400 && statusValue <= 499) {
    const type = typeof e.type === "string" ? e.type : undefined;
    const error = type ? (BODY_PARSER_MESSAGES[type] ?? "Invalid request") : "Invalid request";
    logger.warn("Rejected client request", { ...(type ? { type } : {}), status: statusValue, path: maskAccounts(req.path ?? "") });
    res.status(statusValue).json({ success: false, error });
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
