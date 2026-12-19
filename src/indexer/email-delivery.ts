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
 * Contract event discriminator -> public notification label. `claim` is the
 * on-chain milestone release (usually reached through auto-release), surfaced
 * to subscribers as "auto-release available".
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
  eventId: number;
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
      const { subject, text, html } = renderNotificationEmail(row.notification_type, {
        contractId: row.contract_id,
        milestoneIndex: row.milestone_index ?? undefined,
        unsubscribeUrl: buildUnsubscribeUrl(row.unsubscribe_token),
      });
      const ok = await sendMail({ to: row.email, subject, text, html });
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
