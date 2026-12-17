import { Router } from "express";
import type { Request, Response, NextFunction } from "express";
import express from "express";
import { clientErrorBodySchema } from "../schemas/client-errors.js";
import { makeRouteLimiter } from "../middleware/job-contract-rate-limit.js";
import { sendError } from "../utils/api-response.js";
import logger from "../utils/logger.js";

const router = Router();

export const clientErrorRateLimit = makeRouteLimiter({
  envPrefix: "CLIENT_ERROR_RATE",
  defaultMax: 30,
  defaultWindowMs: 60000,
});

export const resetClientErrorRateLimitBuckets = (): void => {
  clientErrorRateLimit.reset();
};

const jsonParser = express.json({ limit: "4kb" });

/** Fixed responses for body-parser failures; anything else it rejects is a 400. */
const PARSER_ERRORS: Record<number, string> = {
  413: "Payload too large",
  415: "Unsupported media type",
};

/** The route's only body parser: app.ts mounts it ahead of the global one (#1084). */
function parseClientErrorBody(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  // express.json() skips other content types instead of rejecting them.
  // `is` returns null, not false, when there is no body at all.
  // An empty body (Content-Length: 0) has no media type to reject; the handler
  // answers it with a 400 like any other missing body.
  if (req.is("application/json") === false && req.headers["content-length"] !== "0") {
    sendError(res, 415, PARSER_ERRORS[415]);
    return;
  }

  jsonParser(req, res, (err?: unknown) => {
    if (!err) {
      next();
      return;
    }
    const status = (err as { status?: unknown }).status;
    if (typeof status !== "number" || status < 400 || status > 499) {
      next(err);
      return;
    }
    const message = PARSER_ERRORS[status];
    sendError(res, message ? status : 400, message ?? "Invalid request body");
  });
}

router.post(
  "/",
  clientErrorRateLimit,
  parseClientErrorBody,
  (req: Request, res: Response) => {
    const parseResult = clientErrorBodySchema.safeParse(req.body);
    if (!parseResult.success) {
      sendError(res, 400, parseResult.error.issues[0]?.message ?? "Invalid request body");
      return;
    }

    const { source, message, route, status, requestId } = parseResult.data;

    logger.warn("Client error reported", {
      clientError: true,
      source,
      message,
      route,
      status,
      requestId,
      ip: req.ip ?? req.socket?.remoteAddress,
    });

    res.status(204).end();
  },
);

export default router;

