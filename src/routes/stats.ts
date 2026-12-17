import { Router } from "express";
import type { Request, Response } from "express";
import { getPlatformStats } from "../indexer/db.js";
import { setErrorContext } from "../middleware/error-handler.js";
import { sendSuccess } from "../utils/api-response.js";

const router = Router();

// Rate limited by the app-wide generalLimiter mounted on /api.
router.get("/", (_req: Request, res: Response) => {
  setErrorContext(res, { operation: "platform-stats" });
  const stats = getPlatformStats();
  res.setHeader("Cache-Control", "public, max-age=60");
  sendSuccess(res, stats);
});

export default router;
