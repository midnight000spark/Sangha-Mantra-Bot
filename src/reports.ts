import { heldReleaseStatements } from "./controls";
import { sendTelegramMessage } from "./telegram";
import {
  outboundAdmissionStatement,
  beginOutboundInvocation,
  finishOutboundInvocation,
  sendAdmittedCampaignTelegramMessage,
  type OutboundInvocation,
} from "./outbound";
import { addDays, dayBounds, latestReportDay, localDay } from "./time";
import type { Config } from "./types";

const REPORTS_PER_RUN = 7;
const SEND_LEASE_MS = 120_000;

// Any campaign source alias without a matching boundary blocks new snapshots, claims and
// final send authorization. Evaluated inside each SQL statement, not only in preflight.
const aliasBoundaryMissing = (campaign: string) => `EXISTS(SELECT 1 FROM chat_aliases a WHERE a.campaign_id=${campaign}
  AND NOT EXISTS(SELECT 1 FROM automatic_intake_boundaries b WHERE b.campaign_id=a.campaign_id AND b.chat_id=a.chat_id))`;

export interface DailyReport {
  campaign_id: string;
  day: string;
  timezone: string;
  period_start: number;
  period_end: number;
  snapshot_at: number;
  day_total: string;
  total: string;
  correction: string;
  goal: string;
  target_chat_id: number;
  reconstructed_after_restore: number;
  body: string | null;
  status: "PENDING" | "SENDING" | "SENT" | "UNCERTAIN" | "FAILED_KNOWN";
  telegram_message_id: number | null;
}

// D1 maps SQL INTEGER to Number. Decimal text preserves exact aggregated INT64 values.
const reportColumns = `campaign_id, day, timezone, period_start, period_end, snapshot_at,
  CAST(day_total AS TEXT) AS day_total, CAST(total AS TEXT) AS total,
  CAST(correction AS TEXT) AS correction, CAST(goal AS TEXT) AS goal,
  target_chat_id, reconstructed_after_restore, body, status, telegram_message_id`;

export function formatReport(report: DailyReport): string {
  const total = BigInt(report.total);
  const goal = BigInt(report.goal);
  const correction = BigInt(report.correction);
  const remaining = total >= goal ? 0n : goal - total;
  const percentageTenths = total * 1000n / goal;
  const date = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "UTC", year: "numeric", month: "long", day: "numeric",
  }).format(new Date(`${report.day}T00:00:00Z`));
  const number = new Intl.NumberFormat("ru-RU");
  const lines = [
    "Накопление мантр для подношения Гуру",
    `Итоги за ${date}`,
    `За сутки: ${number.format(BigInt(report.day_total))}`,
    `Всего к концу этих суток: ${number.format(total)}`,
    `Осталось до ${number.format(goal)}: ${number.format(remaining)}`,
    `Прогресс: ${number.format(percentageTenths / 10n)},${percentageTenths % 10n}%`,
  ];
  if (correction !== 0n) {
    lines.push(`Поправки к ранее учтённым дням: ${correction > 0n ? "+" : ""}${number.format(correction)}`);
  }
  if (total >= goal) lines.push("Цель достигнута. Продолжаем учитывать накопления.");
  if (report.reconstructed_after_restore) {
    lines.push("Снимок составлен после восстановления базы и сверки данных.");
  }
  return lines.join("\n");
}

/** Persist bounded chronological catchup; MAX(day) is the durable progress marker. */
export async function runReports(
  db: D1Database,
  config: Config,
  token: string,
  nowMs = Date.now(),
  send: typeof sendTelegramMessage = sendTelegramMessage,
  suppliedInvocation?: OutboundInvocation | string,
): Promise<{ created: number; sent: number; uncertain: number; failed: number; paused: boolean }> {
  const owned = typeof suppliedInvocation !== "object" || suppliedInvocation === null;
  const invocation = owned
    ? await beginOutboundInvocation(db, config, "LOCAL", typeof suppliedInvocation === "string" ? suppliedInvocation : undefined)
    : suppliedInvocation;
  try {
    return await runReportsInInvocation(db, config, token, nowMs, send, invocation);
  } finally {
    if (owned) await finishOutboundInvocation(db, invocation);
  }
}

async function runReportsInInvocation(
  db: D1Database,
  config: Config,
  token: string,
  nowMs: number,
  send: typeof sendTelegramMessage,
  invocation: OutboundInvocation,
): Promise<{ created: number; sent: number; uncertain: number; failed: number; paused: boolean }> {
  const startedAt = Date.now();
  const clock = () => nowMs + Date.now() - startedAt;
  const result = { created: 0, sent: 0, uncertain: 0, failed: 0, paused: false };
  // The request may have reached Telegram before the Worker died. Never reacquire it.
  const expired = await db.prepare(`UPDATE daily_reports SET status = 'UNCERTAIN',
    last_error = 'Sending lease expired; check the Telegram chat before retrying', updated_at = ?
    WHERE campaign_id = ? AND status = 'SENDING' AND lease_until <= ?`)
    .bind(clock(), config.campaignId, clock()).run();
  result.uncertain += expired.meta.changes;

  const recovery = await db.prepare(`SELECT r.restored_at,r.reconciled_at,
    EXISTS(SELECT 1 FROM chat_aliases a WHERE a.campaign_id=c.campaign_id AND NOT EXISTS(
      SELECT 1 FROM automatic_intake_boundaries b WHERE b.campaign_id=a.campaign_id AND b.chat_id=a.chat_id)) boundary_missing
    FROM (SELECT ? campaign_id) c LEFT JOIN recovery_state r ON r.campaign_id=c.campaign_id`).bind(config.campaignId)
    .first<{ restored_at: number | null; reconciled_at: number | null; boundary_missing: number }>();
  if (recovery?.boundary_missing || (recovery?.restored_at != null && recovery.reconciled_at === null)) return { ...result, paused: true };
  // A report absent from an old backup may have been published after that backup.
  const restorationDay = recovery?.restored_at != null ? localDay(recovery.restored_at / 1000, config.timezone) : null;

  const last = await db.prepare(`SELECT MAX(day) AS day FROM daily_reports WHERE campaign_id = ?`)
    .bind(config.campaignId).first<{ day: string | null }>();
  let day = last?.day ? addDays(last.day, 1) : config.startDay;
  const eligibleDay = latestReportDay(nowMs, config.timezone, config.reportTime);
  const snapshots: D1PreparedStatement[] = [];
  const reconstructed: boolean[] = [];
  for (let count = 0; day <= eligibleDay && count < REPORTS_PER_RUN; count++, day = addDays(day, 1)) {
    const { start, end } = dayBounds(day, config.timezone);
    // All sums and the previous immutable snapshot are read in one atomic statement.
    snapshots.push(db.prepare(`INSERT OR IGNORE INTO daily_reports
      (campaign_id, day, timezone, period_start, period_end, snapshot_at,
       day_total, total, correction, goal, target_chat_id, reconstructed_after_restore, status, updated_at, publication_hold)
      SELECT ?, ?, ?, ?, ?, ?,
        COALESCE(SUM(CASE WHEN original_date >= ? THEN effective_amount ELSE 0 END), 0),
        COALESCE(SUM(effective_amount), 0),
        COALESCE(SUM(CASE WHEN original_date < ? THEN effective_amount ELSE 0 END), 0)
          - COALESCE((SELECT total FROM daily_reports WHERE campaign_id = ? AND day = ?), 0),
        ?, (SELECT report_chat_id FROM campaigns WHERE id = ?), ?, ?, ?,
        CASE WHEN EXISTS(SELECT 1 FROM campaign_controls WHERE campaign_id=? AND (silent=1 OR held_reports_through>=?))
          OR NOT EXISTS(SELECT 1 FROM campaign_outbound_control WHERE campaign_id=? AND state='OPEN') THEN 1 ELSE 0 END
      FROM contributions WHERE campaign_id = ? AND original_date < ?
      HAVING (? = ? OR EXISTS (SELECT 1 FROM daily_reports WHERE campaign_id = ? AND day = ?))
        AND NOT ${aliasBoundaryMissing("?")}`)
      .bind(config.campaignId, day, config.timezone, start, end, clock(), start, start,
        config.campaignId, addDays(day, -1), config.goal, config.campaignId,
        restorationDay !== null && day < restorationDay ? 1 : 0,
        restorationDay !== null && day < restorationDay ? "UNCERTAIN" : "PENDING", clock(),
        config.campaignId, day, config.campaignId,
        config.campaignId, end, day, config.startDay, config.campaignId, addDays(day, -1), config.campaignId));
    reconstructed.push(restorationDay !== null && day < restorationDay);
  }

  const pendingStatement = db.prepare(`SELECT ${reportColumns} FROM daily_reports
    WHERE campaign_id = ? AND publication_hold=0 AND (status = 'PENDING'
      OR (status = 'FAILED_KNOWN' AND retry_after IS NOT NULL AND retry_after <= ?))
      AND EXISTS(SELECT 1 FROM campaign_outbound_control WHERE campaign_id=? AND state='OPEN')
    ORDER BY day LIMIT ?`).bind(config.campaignId, clock(), config.campaignId, REPORTS_PER_RUN);
  // Snapshot creation and its read-only pending selection share one D1 batch. This saves
  // a Worker subrequest during catch-up without changing any admission or transport fence.
  const seedBatch = await db.batch([...snapshots, pendingStatement]);
  seedBatch.slice(0, snapshots.length).forEach((row, index) => {
    result.created += row.meta.changes;
    if (reconstructed[index]) result.uncertain += row.meta.changes;
  });
  const pending = (seedBatch[seedBatch.length - 1]?.results ?? []) as DailyReport[];
  for (const report of pending) {
    const attempt = crypto.randomUUID();
    const claimTime = clock();
    const descriptor = { operation: "REPORT" as const, businessKey: report.day, invocationId: invocation.invocationId,
      generation: invocation.generation, claimToken: attempt };
    // Claim and durable admission share one D1 transaction, while RETURNING still identifies
    // the claim winner. The separate transport-start fence remains immediately before HTTP.
    const [claimResult, admissionResult] = await db.batch([
      db.prepare(`UPDATE daily_reports SET status = 'SENDING',
      body = COALESCE(body, ?), attempt_token = ?, lease_until = ?,
      target_chat_id = (SELECT report_chat_id FROM campaigns WHERE id = daily_reports.campaign_id),
      attempt_count = attempt_count + 1, retry_after = NULL, last_error = NULL, updated_at = ?
      WHERE campaign_id = ? AND day = ? AND publication_hold=0 AND (status = 'PENDING'
        OR (status = 'FAILED_KNOWN' AND retry_after IS NOT NULL AND retry_after <= ?))
        AND NOT EXISTS (SELECT 1 FROM recovery_state WHERE campaign_id = ? AND reconciled_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM campaign_controls WHERE campaign_id = ? AND silent=1)
        AND EXISTS(SELECT 1 FROM campaign_outbound_control WHERE campaign_id=? AND state='OPEN')
        AND NOT ${aliasBoundaryMissing("daily_reports.campaign_id")}
      RETURNING ${reportColumns}`)
      .bind(report.body ?? formatReport(report), attempt, claimTime + SEND_LEASE_MS, claimTime,
        config.campaignId, report.day, claimTime, config.campaignId, config.campaignId, config.campaignId),
      outboundAdmissionStatement(db, config, descriptor, {
        sql: `EXISTS(SELECT 1 FROM daily_reports r WHERE r.campaign_id=c.campaign_id AND r.day=?
          AND r.status='SENDING' AND r.attempt_token=? AND r.publication_hold=0
          AND NOT EXISTS(SELECT 1 FROM campaign_controls WHERE campaign_id=c.campaign_id AND silent=1)
          AND NOT EXISTS(SELECT 1 FROM recovery_state WHERE campaign_id=c.campaign_id AND reconciled_at IS NULL)
          AND NOT ${aliasBoundaryMissing("r.campaign_id")}
          AND r.target_chat_id=(SELECT report_chat_id FROM campaigns WHERE id=r.campaign_id))`,
        values: [report.day, attempt],
      }, claimTime),
    ]);
    if (!claimResult || !admissionResult) throw new Error("D1 report claim batch returned an incomplete result");
    const claimed = claimResult.results?.[0] as DailyReport | undefined;
    if (!claimed) continue;
    const attemptId = (admissionResult.results?.[0] as { attempt_id: string } | undefined)?.attempt_id ?? null;
    if (!attemptId) {
      // One SQL result distinguishes a lost claim (no row), a policy denial (hold/silent/recovery
      // flags) and a temporary boundary/route refusal. The state may change between the gate and
      // this read: decide by claim ownership and the absence of any policy reason NOW, not by the
      // transient cause still being present, so a fixed boundary/route never invents a hold.
      const denial = await db.prepare(`SELECT publication_hold,
        EXISTS(SELECT 1 FROM campaign_controls WHERE campaign_id=? AND silent=1) AS silent,
        EXISTS(SELECT 1 FROM recovery_state WHERE campaign_id=? AND reconciled_at IS NULL) AS recovery_pending,
        NOT EXISTS(SELECT 1 FROM campaign_outbound_control WHERE campaign_id=? AND state='OPEN') AS outbound_stopped,
        EXISTS(SELECT 1 FROM telegram_outbound_attempts a WHERE a.campaign_id=daily_reports.campaign_id
          AND a.operation='REPORT' AND a.business_key=daily_reports.day AND a.state='UNCERTAIN') AS outbound_attempt_unresolved,
        ${aliasBoundaryMissing("daily_reports.campaign_id")} AS boundary_missing,
        target_chat_id<>(SELECT report_chat_id FROM campaigns WHERE id=daily_reports.campaign_id) AS route_changed
        FROM daily_reports WHERE campaign_id=? AND day=? AND status='SENDING' AND attempt_token=?`)
        .bind(config.campaignId, config.campaignId, config.campaignId, config.campaignId, report.day, attempt)
        .first<{ publication_hold: number; silent: number; recovery_pending: number; outbound_stopped: number; outbound_attempt_unresolved: number; boundary_missing: number; route_changed: number }>();
      if (denial && !denial.publication_hold && !denial.silent && !denial.recovery_pending && !denial.outbound_stopped
        && !denial.outbound_attempt_unresolved) {
        // Known absence of an API call: release only this token; a concurrently set hold survives.
        await db.prepare(`UPDATE daily_reports SET status='PENDING',attempt_token=NULL,lease_until=NULL,
          last_error='Boundary or route gate refused send; Telegram API not called',updated_at=?
          WHERE campaign_id=? AND day=? AND status='SENDING' AND attempt_token=?`)
          .bind(clock(), config.campaignId, report.day, attempt).run();
        continue;
      }
      await db.prepare(`UPDATE daily_reports SET status='PENDING',publication_hold=1,attempt_token=NULL,lease_until=NULL,updated_at=?
        WHERE campaign_id=? AND day=? AND status='SENDING' AND attempt_token=?`)
        .bind(clock(), config.campaignId, report.day, attempt).run();
      result.paused = true;
      continue;
    }
    const outcome = await sendAdmittedCampaignTelegramMessage(db, config, token, descriptor, attemptId,
      claimed.target_chat_id, claimed.body!, undefined, undefined, send, () => clock());
    if (outcome.state === "BLOCKED") {
      await db.prepare(`UPDATE daily_reports SET status='PENDING',publication_hold=1,attempt_token=NULL,lease_until=NULL,
        retry_after=NULL,updated_at=? WHERE campaign_id=? AND day=? AND status='SENDING' AND attempt_token=?`)
        .bind(clock(), config.campaignId, report.day, attempt).run();
      result.paused = true;
      continue;
    }
    if (outcome.state === "SENT") {
      result.sent++;
    } else {
      if (outcome.state === "UNCERTAIN") result.uncertain++;
      else result.failed++;
    }
  }
  return result;
}

export interface ReportResolution {
  day: string;
  action: "confirm_sent" | "retry";
  messageId?: number;
  adminId: number;
  reason: string;
  idempotencyKey: string;
}

export interface ReportDecision {
  outcome: "released" | "resolved" | "denied";
  /** True only when this attempt first changed the durable outcome for the key. */
  appliedNow: boolean;
}

/**
 * The first successfully saved processing of a valid authorized command decides its key:
 * applied (held release or terminal resolution) or denied. Later silence/state changes and
 * redeliveries read that outcome; a full batch rollback leaves the key undecided.
 */
export async function decideReport(
  db: D1Database,
  config: Config,
  resolution: ReportResolution,
  nowMs = Date.now(),
): Promise<ReportDecision | null> {
  if (!config.adminIds.includes(resolution.adminId)) throw new Error("Administrator is not authorized");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(resolution.day)
    || !resolution.reason.trim() || resolution.reason.length > 1000
    || !resolution.idempotencyKey || resolution.idempotencyKey.length > 200
    || (resolution.action !== "confirm_sent" && resolution.action !== "retry")
    || (resolution.action === "confirm_sent" && (!Number.isSafeInteger(resolution.messageId) || resolution.messageId! <= 0))
    || (resolution.action === "retry" && resolution.messageId !== undefined)) {
    return null;
  }
  const key = resolution.idempotencyKey;
  // Telegram retries carry the same update key. Read its first committed decision before
  // looking at mutable outbox state, so an old /report_retry can never bind to attempt B.
  const savedResolution = await db.prepare(`SELECT 1 AS saved FROM report_resolutions WHERE idempotency_key=?
    UNION ALL SELECT 1 FROM outbound_manual_decisions WHERE decision_id=?
    UNION ALL SELECT 1 FROM operational_events WHERE event_key=? AND kind IN ('HELD_REPORT_RELEASE','REPORT_RESOLUTION_DENIED','STALE_RECOVERY_COMMAND')
    UNION ALL SELECT 1 FROM notices WHERE notice_key='admin:'||? LIMIT 1`)
    .bind(key, key, key, key).first<{ saved: number }>();
  if (savedResolution) {
    const resolved = await db.prepare("SELECT 1 FROM report_resolutions WHERE idempotency_key=?").bind(key).first();
    if (resolved) return { outcome: "resolved", appliedNow: false };
    const released = await db.prepare("SELECT 1 FROM operational_events WHERE event_key=? AND kind='HELD_REPORT_RELEASE'").bind(key).first();
    if (released) return { outcome: "released", appliedNow: false };
    const denied = await db.prepare("SELECT 1 FROM operational_events WHERE event_key=? AND kind IN ('REPORT_RESOLUTION_DENIED','STALE_RECOVERY_COMMAND')")
      .bind(key).first();
    if (denied || await db.prepare("SELECT 1 FROM notices WHERE notice_key='admin:'||?").bind(key).first()) {
      return { outcome: "denied", appliedNow: false };
    }
    return { outcome: "resolved", appliedNow: false };
  }
  const held = resolution.action === "retry"
    ? heldReleaseStatements(db, config, resolution.day, resolution.adminId, key, resolution.reason.trim(), nowMs, crypto.randomUUID())
    : [];
  const decision = db.prepare(`INSERT INTO outbound_manual_decisions
    (decision_id,campaign_id,operation,business_key,attempt_id,generation,actor_id,outcome,telegram_message_id,created_at)
    SELECT ?,r.campaign_id,'REPORT',r.day,
      (SELECT a.attempt_id FROM telegram_outbound_attempts a JOIN telegram_outbound_invocations i
        ON i.invocation_id=a.invocation_id WHERE a.campaign_id=r.campaign_id AND a.operation='REPORT'
          AND a.business_key=r.day AND a.state='UNCERTAIN' AND a.completed_at IS NOT NULL AND i.state<>'OPEN'
        ORDER BY a.admitted_at DESC LIMIT 1),
      COALESCE((SELECT a.gate_generation FROM telegram_outbound_attempts a JOIN telegram_outbound_invocations i
        ON i.invocation_id=a.invocation_id WHERE a.campaign_id=r.campaign_id AND a.operation='REPORT'
          AND a.business_key=r.day AND a.state='UNCERTAIN' AND a.completed_at IS NOT NULL AND i.state<>'OPEN'
        ORDER BY a.admitted_at DESC LIMIT 1),c.generation),?,?,?,?
    FROM daily_reports r JOIN campaign_outbound_control c ON c.campaign_id=r.campaign_id
    WHERE r.campaign_id=? AND r.day=? AND r.status IN ('UNCERTAIN','FAILED_KNOWN')
      AND (?='confirm_sent' OR NOT EXISTS(SELECT 1 FROM campaign_controls WHERE campaign_id=r.campaign_id AND silent=1))
      AND NOT EXISTS(SELECT 1 FROM telegram_outbound_attempts a JOIN telegram_outbound_invocations i
        ON i.invocation_id=a.invocation_id WHERE a.campaign_id=r.campaign_id AND a.operation='REPORT'
          AND a.business_key=r.day AND (a.completed_at IS NULL OR i.state='OPEN'))
      AND NOT EXISTS(SELECT 1 FROM report_resolutions WHERE idempotency_key=?)
      AND NOT EXISTS(SELECT 1 FROM operational_events WHERE event_key=?)
      AND NOT EXISTS(SELECT 1 FROM notices WHERE notice_key='admin:'||?)
    ON CONFLICT(decision_id) DO NOTHING`)
    .bind(key, resolution.adminId, resolution.action === "confirm_sent" ? "SENT" : "FAILED_KNOWN",
      resolution.messageId ?? null, nowMs, config.campaignId, resolution.day, resolution.action, key, key, key);
  // A saved decision names the attempt it selected on first application. Replays cannot select a later attempt.
  const terminal = db.prepare(`INSERT OR IGNORE INTO report_resolutions
    (idempotency_key, campaign_id, day, at, admin_id, action, reason, telegram_message_id, previous_state)
    SELECT d.decision_id,r.campaign_id,r.day,?, ?, ?, ?, ?, r.status
    FROM daily_reports r JOIN outbound_manual_decisions d ON d.decision_id=?
      AND d.campaign_id=r.campaign_id AND d.operation='REPORT' AND d.business_key=r.day
    WHERE r.campaign_id=? AND r.day=? AND r.status IN ('UNCERTAIN','FAILED_KNOWN')
      AND NOT EXISTS(SELECT 1 FROM operational_events WHERE event_key=?)`)
    .bind(nowMs, resolution.adminId, resolution.action, resolution.reason.trim(), resolution.messageId ?? null,
      key, config.campaignId, resolution.day, key);
  const holdClear = db.prepare(`UPDATE daily_reports SET publication_hold=CASE
      WHEN NOT EXISTS(SELECT 1 FROM campaign_outbound_control WHERE campaign_id=? AND state='OPEN') THEN 1 ELSE 0 END
    WHERE campaign_id=? AND day=? AND changes()=1`)
    .bind(config.campaignId, config.campaignId, resolution.day);
  const attemptReconcile = db.prepare(`UPDATE telegram_outbound_attempts SET state=?,transport_state='RECONCILED',
      completed_at=COALESCE(completed_at,?),telegram_message_id=?,result_code=?,resolution_event_key=?,resolved_by=?,
      resolved_at=?,resolution_reason=?
    WHERE attempt_id=(SELECT attempt_id FROM outbound_manual_decisions WHERE decision_id=? AND attempt_id IS NOT NULL)
      AND state='UNCERTAIN' AND transport_state='FINISHED' AND completed_at IS NOT NULL
      AND EXISTS(SELECT 1 FROM telegram_outbound_invocations i WHERE i.invocation_id=telegram_outbound_attempts.invocation_id AND i.state<>'OPEN')
      AND EXISTS(SELECT 1 FROM report_resolutions rr WHERE rr.idempotency_key=? AND rr.campaign_id=telegram_outbound_attempts.campaign_id
        AND rr.day=telegram_outbound_attempts.business_key AND rr.action=?)`)
    .bind(resolution.action === "confirm_sent" ? "SENT" : "FAILED_KNOWN", nowMs, resolution.messageId ?? null,
      resolution.action === "confirm_sent" ? "ADMIN_CONFIRMED_SENT" : "ADMIN_CONFIRMED_NOT_SENT",
      key, resolution.adminId, nowMs, resolution.reason.trim(), key, key, resolution.action);
  const attemptEvent = db.prepare(`INSERT INTO campaign_outbound_events
      (event_id,campaign_id,action,generation,actor_id,detail,created_at)
    SELECT ?,c.campaign_id,'ATTEMPT_RECONCILED',c.generation,?,?,?
    FROM campaign_outbound_control c JOIN telegram_outbound_attempts a ON a.campaign_id=c.campaign_id
      AND a.resolution_event_key=? AND a.transport_state='RECONCILED'
    ON CONFLICT(event_id) DO NOTHING`)
    .bind(`outbound-report-resolution:${key}`, resolution.adminId,
      JSON.stringify({ source: "REPORT_RESOLUTION", eventKey: key, day: resolution.day, action: resolution.action }),
      nowMs, key);
  const denied = db.prepare(`INSERT INTO operational_events(event_key,campaign_id,kind,actor_id,detail,created_at)
    SELECT ?,?,'REPORT_RESOLUTION_DENIED',?,?,? WHERE NOT EXISTS(SELECT 1 FROM report_resolutions WHERE idempotency_key=?)
      AND NOT EXISTS(SELECT 1 FROM outbound_manual_decisions WHERE decision_id=?)
      AND NOT EXISTS(SELECT 1 FROM operational_events WHERE event_key=?)
      AND NOT EXISTS(SELECT 1 FROM notices WHERE notice_key='admin:'||?)
    ON CONFLICT(event_key) DO NOTHING`)
    .bind(key, config.campaignId, resolution.adminId,
      JSON.stringify({ day: resolution.day, action: resolution.action, messageId: resolution.messageId ?? null, reason: resolution.reason.trim() }),
      nowMs, key, key, key, key);
  const rows = await db.batch([...held, decision, terminal, holdClear, attemptReconcile, attemptEvent, denied]);
  if (resolution.action === "retry" && (rows[held.length - 1]?.results.length ?? 0) > 0 && held.length > 0) {
    return { outcome: "released", appliedNow: true };
  }
  const decisionIndex = held.length;
  const terminalIndex = decisionIndex + 1;
  if ((rows[decisionIndex]?.meta.changes ?? 0) > 0 && (rows[terminalIndex]?.meta.changes ?? 0) > 0) {
    return { outcome: "resolved", appliedNow: true };
  }
  // No effect in this batch: read the outcome already saved for this exact key.
  const saved = await db.prepare(`SELECT action FROM report_resolutions WHERE idempotency_key=?`).bind(key).first<{ action: string }>();
  if (saved) return { outcome: "resolved", appliedNow: false };
  const savedDecision = await db.prepare(`SELECT outcome FROM outbound_manual_decisions WHERE decision_id=? AND campaign_id=?`)
    .bind(key, config.campaignId).first<{ outcome: string }>();
  if (savedDecision) return { outcome: "resolved", appliedNow: false };
  const receipt = await db.prepare(`SELECT kind FROM operational_events WHERE event_key=?
    AND kind IN ('HELD_REPORT_RELEASE','REPORT_RESOLUTION_DENIED','STALE_RECOVERY_COMMAND')`).bind(key).first<{ kind: string }>();
  if (receipt?.kind === "HELD_REPORT_RELEASE") return { outcome: "released", appliedNow: false };
  if (receipt || await db.prepare(`SELECT 1 FROM notices WHERE notice_key='admin:'||?`).bind(key).first()) {
    return { outcome: "denied", appliedNow: false };
  }
  return { outcome: "denied", appliedNow: (rows[held.length + 2]?.meta.changes ?? 0) > 0 };
}

export async function resolveReport(
  db: D1Database,
  config: Config,
  resolution: ReportResolution,
  nowMs = Date.now(),
): Promise<boolean> {
  const decision = await decideReport(db, config, resolution, nowMs);
  return decision !== null && decision.outcome !== "denied" && decision.appliedNow;
}
