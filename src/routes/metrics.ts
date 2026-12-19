import { Router } from "express";
import type { Request, Response } from "express";
import { collectIndexerMetrics } from "../indexer/indexer_metrics_collector.js";

const router = Router();

router.get("/", (_req: Request, res: Response) => {
  const m = collectIndexerMetrics();
  const lines: string[] = [
    "# HELP escrow_indexer_last_ledger Last indexed Stellar ledger sequence",
    "# TYPE escrow_indexer_last_ledger gauge",
    `escrow_indexer_last_ledger ${m.lastIndexedLedger}`,
    "# HELP escrow_indexer_events_total Total indexed contract events",
    "# TYPE escrow_indexer_events_total counter",
    `escrow_indexer_events_total ${m.totalEvents}`,
    "# HELP escrow_indexer_active_contracts Number of active monitored contracts",
    "# TYPE escrow_indexer_active_contracts gauge",
    `escrow_indexer_active_contracts ${m.activeContractsCount}`,
    "# HELP escrow_webhook_subscriptions_total Total configured webhook subscriptions",
    "# TYPE escrow_webhook_subscriptions_total gauge",
    `escrow_webhook_subscriptions_total ${m.totalSubscriptions}`,
  ];

  for (const [eventType, count] of Object.entries(m.eventsByType)) {
    const safeType = eventType.replace(/[^a-zA-Z0-9_]/g, "_");
    lines.push(`escrow_indexer_events_by_type{event_type="${safeType}"} ${count}`);
  }

  res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
  res.status(200).send(`${lines.join("\n")}\n`);
});

export default router;
