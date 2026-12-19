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
// Hooks into the indexed-event feed the same way webhooks do, but runs on its
// own queue so a slow SMTP server never blocks indexing or webhook delivery.
// Only *confirmed* subscriptions receive mail, and only for events whose
// contract discriminator maps to a subscribed notification type.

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
  email: string;
  unsubscribeToken: string;
  contractId: string;
  eventId: string;
  type: NotificationEventType;
  milestoneIndex?: number;
}

/** Cap on the in-flight queue; excess jobs are dropped and counted. */
const MAX_SEEN_KEYS = 10000;

let queue: EmailJob[] = [];
let seen = new Set<string>();
let dropped = 0;
let processing: Promise<void> = Promise.resolve();

/** Reset the queue/dedup state (used by tests). */
export function resetEmailDeliveryQueueForTests(): void {
  queue = [];
  seen = new Set<string>();
  dropped = 0;
  processing = Promise.resolve();
}

/** Await every queued email send (used by tests). Never rejects. */
export function flushEmailDeliveryQueueForTests(): Promise<void> {
  return processing;
}

/** Number of jobs dropped because the queue was at capacity (tests/metrics). */
export function getDroppedEmailJobs(): number {
  return dropped;
}

function enqueueJob(job: EmailJob): void {
  const key = `${job.subscriptionId}:${job.eventId}`;
  if (seen.has(key)) return;
  seen.add(key);
  if (seen.size > MAX_SEEN_KEYS) seen = new Set<string>();

  if (queue.length >= config.emailDeliveryQueueMax) {
    dropped += 1;
    if (dropped === 1 || dropped % 100 === 0) {
      logger.warn("Email delivery queue full – dropping notification", {
        dropped,
        queueLength: queue.length,
      });
    }
    return;
  }
  queue.push(job);
}

async function processQueue(): Promise<void> {
  while (queue.length > 0) {
    const job = queue.shift();
    if (!job) continue;
    try {
      const { subject, text, html } = renderNotificationEmail(job.type, {
        contractId: job.contractId,
        milestoneIndex: job.milestoneIndex,
        unsubscribeUrl: buildUnsubscribeUrl(job.unsubscribeToken),
      });
      await sendMail({ to: job.email, subject, text, html });
    } catch (err) {
      // sendMail already swallows transport errors; this guards template /
      // rendering failures so one bad job cannot stop the queue.
      logger.warn("Email notification delivery failed", {
        subscriptionId: job.subscriptionId,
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

async function fetchJobForReminders(contractId: string): Promise<any | null> {
  // Local import to avoid circular deps at module load.
  const { server, buildSimulationTx, parseJobFromResult } = await import("../routes/jobs/shared.js");
  const simulate = async (method: "get_escrow_state" | "get_job") => {
    const tx = buildSimulationTx(contractId, method);
    return server.simulateTransaction(tx);
  };
  let result = await simulate("get_escrow_state");
  if ("error" in result) {
    const msg = String((result as any).error);
    if (/not found|unrecognized|missing|unknown|no such/i.test(msg)) {
      result = await simulate("get_job");
    }
  }
  if ("error" in result) return null;
  try {
    return parseJobFromResult(result as any, contractId);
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
    let job: any;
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
      const milestone = (job.milestones ?? []).find((m: any) => m.index === delivery.milestoneIndex);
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
            email: sub.email,
            unsubscribeToken: sub.unsubscribe_token,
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
  if (subscriptions.length === 0) return;

  const contractFilter = contractIds ? new Set(contractIds) : null;
  const byContract = new Map<string, EmailSubscription[]>();
  for (const sub of subscriptions) {
    if (contractFilter && !contractFilter.has(sub.contract_id)) continue;
    const list = byContract.get(sub.contract_id) ?? [];
    list.push(sub);
    byContract.set(sub.contract_id, list);
  }
  if (byContract.size === 0) return;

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

  let enqueued = 0;
  for (const event of events) {
    const type = notificationTypeForEvent(event.event_type);
    if (!type) continue;
    const milestoneIndex = extractMilestoneIndex(event.data_json);
    for (const sub of byContract.get(event.contract_id) ?? []) {
      if (!subscriptionWants(sub, type)) continue;
      enqueueJob({
        subscriptionId: sub.id,
        email: sub.email,
        unsubscribeToken: sub.unsubscribe_token,
        contractId: sub.contract_id,
        eventId: String(event.id),
        type,
        milestoneIndex,
      });
      enqueued += 1;
    }
  }

  if (enqueued > 0) {
    processing = processing.then(
      () => processQueue(),
      () => processQueue(),
    );
  }
  return processing;
}
