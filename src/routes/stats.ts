import { Router } from "express";
import type { Request, Response } from "express";
import { getAdminOverview, getPlatformStats } from "../indexer/db.js";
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

// Public mirror of GET /api/admin/overview (#1174): all figures come from
// public on-chain events so the static admin dashboard can render them
// without holding an admin API key.
router.get("/overview", (_req: Request, res: Response) => {
  setErrorContext(res, { operation: "platform-overview" });
  const overview = getAdminOverview();
  res.setHeader("Cache-Control", "public, max-age=300");
  sendSuccess(res, overview);
});

export default router;
