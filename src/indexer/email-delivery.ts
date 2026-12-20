import { config } from "../config.js";
import logger from "../utils/logger.js";
import { formatError } from "../utils/format-error.js";
import { isEmailNotificationsEnabled, sendMail } from "../utils/mail.js";
import {
  buildUnsubscribeUrl,
  renderNotificationEmail,
} from "../utils/email-templates.js";
import type { NotificationEventType } from "../schemas/notifications.js";
import {
  getConfirmedEmailSubscriptions,
  getDb,
  type EmailSubscription,
  type EventDbRow,
} from "./db.js";

// ---------------------------------------------------------------------------
// Per-contract email delivery pipeline (#1044)
// ---------------------------------------------------------------------------
// Hooks into the indexed-event feed the same way webhooks do, but delivery is
// persisted in email_deliveries so a slow SMTP server, a dropped in-memory
// queue, or a restart does not lose notifications. The unique
// (subscription_id, event_id) key is the dedup source of truth (#1143).

/**
 * Contract event discriminator -> public notification label. `claim` is emitted
 * after the on-chain auto-release transfer completes, so the notification
 * confirms a completed release.
 */
export const CONTRACT_EVENT_TO_NOTIFICATION: Record<string, NotificationEventType> = {
  deliver: "delivered",
  approve: "approved",
  dispute: "disputed",
  claim: "auto_release_available",
};

/** Public notification label for a contract event, or null when unmapped. */
export function notificationTypeForEvent(
  eventType: string,
): NotificationEventType | null {
  return CONTRACT_EVENT_TO_NOTIFICATION[eventType] ?? null;
}

/** Parse a stored `event_types` value into a list of labels (or ["*"]). */
function parseSubscribedTypes(raw: string): string[] {
  if (raw === "*") return ["*"];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((t): t is string => typeof t === "string");
  } catch {
    return [];
  }
}

function subscriptionWants(
  subscription: EmailSubscription,
  type: NotificationEventType,
): boolean {
  const types = parseSubscribedTypes(subscription.event_types);
  return types.includes("*") || types.includes(type);
}

/** Best-effort `milestone_index` extraction from an event's decoded payload. */
function extractMilestoneIndex(dataJson: string): number | undefined {
  try {
    const parsed = JSON.parse(dataJson) as Record<string, unknown> | null;
    const raw = parsed?.milestone_index;
    if (typeof raw === "number" && Number.isInteger(raw)) return raw;
    if (typeof raw === "string" && raw.trim() !== "") {
      const value = Number(raw);
      if (Number.isInteger(value)) return value;
    }
  } catch {
    // Undecodable payloads simply omit the milestone index.
  }
  return undefined;
}

interface EmailJob {
  subscriptionId: number;
  eventId: number | string;
  contractId: string;
  type: NotificationEventType;
  milestoneIndex?: number;
}

let dropped = 0;
let processing: Promise<void> = Promise.resolve();

/** Reset the queue/dedup state (used by tests). */
export function resetEmailDeliveryQueueForTests(): void {
  dropped = 0;
  processing = Promise.resolve();
  try {
    getDb().prepare("DELETE FROM email_deliveries").run();
  } catch {
    // DB may not be initialized in isolated unit tests.
  }
}

/** Await every queued email send (used by tests). Never rejects. */
export function flushEmailDeliveryQueueForTests(): Promise<void> {
  return processing;
}

/** Number of jobs dropped because the queue was at capacity (tests/metrics). */
export function getDroppedEmailJobs(): number {
  return dropped;
}

const MAX_ATTEMPTS = 5;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 30 * 60_000;

function backoffMs(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.max(1, attempts));
}

function enqueueJob(job: EmailJob): void {
  const db = getDb();
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO email_deliveries
        (subscription_id, event_id, contract_id, notification_type, milestone_index, status, attempts, next_attempt_at)
       VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL)`,
    )
    .run(
      job.subscriptionId,
      job.eventId,
      job.contractId,
      job.type,
      job.milestoneIndex ?? null,
    );
  // Persistent unique key (subscription_id, event_id) is the dedup source of truth (#1143).
  if (result.changes === 0) return;

  const pendingCount = (
    db
      .prepare(
        `SELECT COUNT(*) as n FROM email_deliveries WHERE status IN ('pending','failed')`,
      )
      .get() as { n: number }
  ).n;
  if (pendingCount > config.emailDeliveryQueueMax) {
    // Keep the row for dedup/retry (#1142/#1143); count the over-cap enqueue.
    dropped += 1;
    if (dropped === 1 || dropped % 100 === 0) {
      logger.warn("Email delivery queue over capacity – deferring notification", {
        dropped,
        pendingCount,
      });
    }
  }
}

type PendingEmailRow = {
  id: number;
  subscription_id: number;
  contract_id: string;
  notification_type: NotificationEventType;
  milestone_index: number | null;
  attempts: number;
  email: string;
  unsubscribe_token: string;
  confirmed: number;
};

async function processPendingEmailDeliveries(): Promise<void> {
  const db = getDb();
  const now = Date.now();
  const rows = db
    .prepare(
      `SELECT d.id, d.subscription_id, d.contract_id, d.notification_type, d.milestone_index, d.attempts,
              s.email, s.unsubscribe_token, s.confirmed
         FROM email_deliveries d
         JOIN email_subscriptions s ON s.id = d.subscription_id
        WHERE d.status IN ('pending', 'failed')
          AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= ?)
        ORDER BY d.id ASC
        LIMIT ?`,
    )
    .all(now, config.emailDeliveryQueueMax) as PendingEmailRow[];

  for (const row of rows) {
    if (!row.confirmed) {
      db.prepare(
        `UPDATE email_deliveries SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      ).run(row.id);
      continue;
    }

    try {
      const unsubscribeUrl = buildUnsubscribeUrl(row.unsubscribe_token);
      const { subject, text, html } = renderNotificationEmail(row.notification_type, {
        contractId: row.contract_id,
        milestoneIndex: row.milestone_index ?? undefined,
        unsubscribeUrl,
      });
      // #1122: every recurring notification (not the one-time confirmation
      // email) advertises RFC 8058 one-click unsubscribe so mail clients can
      // offer their native control instead of recipients hitting "report spam".
      const ok = await sendMail({
        to: row.email,
        subject,
        text,
        html,
        headers: {
          "List-Unsubscribe": `<${unsubscribeUrl}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
      });
      if (ok) {
        db.prepare(
          `UPDATE email_deliveries
              SET status = 'sent', attempts = attempts + 1, last_error = NULL, next_attempt_at = NULL, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`,
        ).run(row.id);
      } else {
        const attempts = row.attempts + 1;
        const status = attempts >= MAX_ATTEMPTS ? "dead" : "failed";
        db.prepare(
          `UPDATE email_deliveries
              SET status = ?, attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`,
        ).run(
          status,
          attempts,
          "send failed",
          status === "dead" ? null : now + backoffMs(attempts),
          row.id,
        );
      }
    } catch (err) {
      const attempts = row.attempts + 1;
      const status = attempts >= MAX_ATTEMPTS ? "dead" : "failed";
      db.prepare(
        `UPDATE email_deliveries
            SET status = ?, attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
      ).run(
        status,
        attempts,
        formatError(err),
        status === "dead" ? null : now + backoffMs(attempts),
        row.id,
      );
      logger.warn("Email notification delivery failed", {
        subscriptionId: row.subscription_id,
        error: formatError(err),
      });
    }
  }
}


const REMINDER_THRESHOLDS_HOURS = [24, 0] as const;

function ensureReminderTable(): void {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS auto_release_reminders (
      contract_id TEXT NOT NULL,
      milestone_index INTEGER NOT NULL,
      threshold_hours INTEGER NOT NULL,
      deadline_at INTEGER NOT NULL,
      sent_at INTEGER NOT NULL,
      PRIMARY KEY (contract_id, milestone_index, threshold_hours, deadline_at)
    );
  `);
}

function wasReminderSent(
  contractId: string,
  milestoneIndex: number,
  thresholdHours: number,
  deadlineAt: number,
): boolean {
  const row = getDb()
    .prepare(
      `SELECT 1 FROM auto_release_reminders
       WHERE contract_id = ? AND milestone_index = ? AND threshold_hours = ? AND deadline_at = ?`,
    )
    .get(contractId, milestoneIndex, thresholdHours, deadlineAt);
  return !!row;
}

function markReminderSent(
  contractId: string,
  milestoneIndex: number,
  thresholdHours: number,
  deadlineAt: number,
): void {
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO auto_release_reminders
       (contract_id, milestone_index, threshold_hours, deadline_at, sent_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(contractId, milestoneIndex, thresholdHours, deadlineAt, Math.floor(Date.now() / 1000));
}

function milestoneIsTerminal(contractId: string, milestoneIndex: number): boolean {
  // Any approve/dispute/claim/resolve/arbsplit after the latest deliver means stop.
  const row = getDb()
    .prepare(
      `SELECT event_type, timestamp, id FROM events
       WHERE contract_id = ?
         AND COALESCE(CAST(json_extract(data_json, '$.milestone_index') AS INTEGER), -1) = ?
       ORDER BY timestamp DESC, id DESC
       LIMIT 20`,
    )
    .all(contractId, milestoneIndex) as Array<{ event_type: string }>;
  if (row.length === 0) return true;
  // find latest relevant event
  for (const ev of row) {
    if (ev.event_type === "approve" || ev.event_type === "dispute" || ev.event_type === "claim" || ev.event_type === "resolve" || ev.event_type === "dispute_resolved" || ev.event_type === "arbsplit" || ev.event_type === "dispescal") {
      return true;
    }
    if (ev.event_type === "deliver") {
      return false;
    }
    // extend/m_ext etc don't make it terminal; keep scanning
  }
  return true;
}

function latestDeliveriesByMilestone(contractId: string): Array<{ milestoneIndex: number; deliveredAt: number }> {
  const rows = getDb()
    .prepare(
      `SELECT json_extract(data_json, '$.milestone_index') AS mi,
              COALESCE(CAST(json_extract(data_json, '$.delivered_at') AS INTEGER), timestamp) AS delivered_at
       FROM events
       WHERE contract_id = ? AND event_type = 'deliver'
       ORDER BY timestamp DESC, id DESC`,
    )
    .all(contractId) as Array<{ mi: number | null; delivered_at: number | null }>;
  const seen = new Set<number>();
  const out: Array<{ milestoneIndex: number; deliveredAt: number }> = [];
  for (const r of rows) {
    if (r.mi == null || !Number.isInteger(Number(r.mi))) continue;
    const mi = Number(r.mi);
    if (seen.has(mi)) continue;
    seen.add(mi);
    if (r.delivered_at == null) continue;
    out.push({ milestoneIndex: mi, deliveredAt: Number(r.delivered_at) });
  }
  return out;
}

interface ReminderJob {
  autoReleaseSeconds?: unknown;
  milestones?: Array<{ index: number; status?: unknown; deliveredAt?: unknown }>;
}

async function fetchJobForReminders(contractId: string): Promise<ReminderJob | null> {
  // Local import to avoid circular deps at module load.
  const { server, buildSimulationTx, parseJobFromResult } = await import("../routes/jobs/shared.js");
  const simulate = async (method: "get_escrow_state" | "get_job") => {
    const tx = buildSimulationTx(contractId, method);
    return server.simulateTransaction(tx);
  };
  let result = await simulate("get_escrow_state");
  if ("error" in result) {
    const msg = String((result as { error?: unknown }).error);
    if (/not found|unrecognized|missing|unknown|no such/i.test(msg)) {
      result = await simulate("get_job");
    }
  }
  if ("error" in result) return null;
  try {
    return parseJobFromResult(result as never, contractId) as ReminderJob;
  } catch {
    return null;
  }
}

/**
 * Periodic maintenance: send auto-release reminders for delivered milestones.
 * - One reminder per (contract, milestone, threshold, deadline) across restarts.
 * - Deadline is derived from current on-chain state so extensions move it.
 * - Stops once milestone is approved, disputed or claimed.
 */
export async function sendDueAutoReleaseReminders(): Promise<void> {
  if (!isEmailNotificationsEnabled()) return;
  const subs = getConfirmedEmailSubscriptions().filter((s) =>
    subscriptionWants(s, "auto_release_reminder" as NotificationEventType),
  );
  if (subs.length === 0) return;

  ensureReminderTable();

  const byContract = new Map<string, EmailSubscription[]>();
  for (const sub of subs) {
    const list = byContract.get(sub.contract_id) ?? [];
    list.push(sub);
    byContract.set(sub.contract_id, list);
  }

  const nowSec = Math.floor(Date.now() / 1000);

  for (const [contractId, contractSubs] of byContract.entries()) {
    let job: ReminderJob | null;
    try {
      job = await fetchJobForReminders(contractId);
    } catch (err) {
      logger.warn("Auto-release reminder: failed to fetch job state", {
        contractId,
        error: formatError(err),
      });
      continue;
    }
    if (!job) continue;
    const autoReleaseSeconds = Number(job.autoReleaseSeconds ?? 0);
    if (!Number.isFinite(autoReleaseSeconds) || autoReleaseSeconds <= 0) continue;

    const deliveries = latestDeliveriesByMilestone(contractId);
    for (const delivery of deliveries) {
      if (milestoneIsTerminal(contractId, delivery.milestoneIndex)) continue;
      const milestone = (job.milestones ?? []).find((m) => m.index === delivery.milestoneIndex);
      if (!milestone) continue;
      const status = String(milestone.status ?? "");
      if (status !== "Delivered") continue;

      // Use on-chain deliveredAt when available, else event timestamp.
      const deliveredAtSec = Number(milestone.deliveredAt ?? delivery.deliveredAt ?? 0);
      if (!Number.isFinite(deliveredAtSec) || deliveredAtSec <= 0) continue;
      const deadlineAtSec = deliveredAtSec + autoReleaseSeconds;

      for (const thresholdHours of REMINDER_THRESHOLDS_HOURS) {
        const thresholdSec = thresholdHours * 3600;
        const windowStart = deadlineAtSec - thresholdSec;
        // Send when we're within the window (from windowStart up to 24h after deadline).
        if (nowSec < windowStart) continue;
        if (nowSec > deadlineAtSec + 24 * 3600) continue;
        if (wasReminderSent(contractId, delivery.milestoneIndex, thresholdHours, deadlineAtSec)) continue;

        for (const sub of contractSubs) {
          enqueueJob({
            subscriptionId: sub.id,
            contractId,
            eventId: `auto-release-reminder:${delivery.milestoneIndex}:${thresholdHours}:${deadlineAtSec}`,
            type: "auto_release_reminder" as NotificationEventType,
            milestoneIndex: delivery.milestoneIndex,
          });
        }
        markReminderSent(contractId, delivery.milestoneIndex, thresholdHours, deadlineAtSec);
        logger.info("Auto-release reminder enqueued", {
          contractId,
          milestoneIndex: delivery.milestoneIndex,
          thresholdHours,
          deadlineAtSec,
        });
      }
    }
  }

  await processing;
}

/**
 * Read the events in `[startLedger, endLedger]` for contracts with confirmed
 * email subscriptions, enqueue matching notifications and start draining the
 * queue. Returns a promise that settles when this batch has been processed and
 * never rejects, so the poller can fire-and-forget it.
 */
export async function enqueueEmailNotifications(
  startLedger: number,
  endLedger: number,
  contractIds?: string[],
): Promise<void> {
  if (!isEmailNotificationsEnabled()) return;

  const subscriptions = getConfirmedEmailSubscriptions();

  const contractFilter = contractIds ? new Set(contractIds) : null;
  const byContract = new Map<string, EmailSubscription[]>();
  for (const sub of subscriptions) {
    if (contractFilter && !contractFilter.has(sub.contract_id)) continue;
    const list = byContract.get(sub.contract_id) ?? [];
    list.push(sub);
    byContract.set(sub.contract_id, list);
  }

  if (byContract.size > 0) {
    const db = getDb();
    const scopedContractIds = [...byContract.keys()];
    const placeholders = scopedContractIds.map(() => "?").join(", ");
    const events = db
      .prepare(
        `SELECT * FROM events
         WHERE ledger_sequence >= ? AND ledger_sequence <= ?
           AND contract_id IN (${placeholders})
         ORDER BY ledger_sequence ASC, id ASC`,
      )
      .all(startLedger, endLedger, ...scopedContractIds) as EventDbRow[];

    for (const event of events) {
      const type = notificationTypeForEvent(event.event_type);
      if (!type) continue;
      const milestoneIndex = extractMilestoneIndex(event.data_json);
      for (const sub of byContract.get(event.contract_id) ?? []) {
        if (!subscriptionWants(sub, type)) continue;
        enqueueJob({
          subscriptionId: sub.id,
          eventId: event.id,
          contractId: sub.contract_id,
          type,
          milestoneIndex,
        });
      }
    }
  }

  // Process pending/failed-due deliveries (also acts as retry sweep) (#1142).
  processing = processing.then(
    () => processPendingEmailDeliveries(),
    () => processPendingEmailDeliveries(),
  );
  return processing;
}
