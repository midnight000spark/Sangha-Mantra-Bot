import { getConfig, validateDeploymentIdentity } from "./config";
import { silenceState } from "./controls";
import { totals } from "./core";
import type { Config, Env } from "./types";

interface OutboxCounts {
  pending: number;
  sending: number;
  uncertain: number;
  failed: number;
  held: number;
}

const headers = { "Cache-Control": "no-store" };
const scope = {
  scope: "local-observed",
  external: "not_assessed",
  productionGo: false,
  // Ordinary queued work is not a fault; this endpoint does not certify drain.
  pendingWorkBlocksReadiness: false,
} as const;

async function campaign(db: D1Database, config: Config) {
  await validateDeploymentIdentity(db, config);
  const stored = await db.prepare("SELECT timezone,start_day,goal FROM campaigns WHERE id=?")
    .bind(config.campaignId).first<{ timezone: string; start_day: string; goal: number }>();
  // report_chat_id can legitimately change through the existing migration handler.
  if (!stored || stored.timezone !== config.timezone || stored.start_day !== config.startDay || stored.goal !== config.goal) {
    throw new Error("Campaign configuration unavailable");
  }
  // Compile the remaining safety-schema projections even when these tables are empty.
  // Row counts alone cannot detect an incomplete silent/source/fence migration.
  await db.prepare(`SELECT n.source_event_key,w.command_at,w.nonce,e.event_id,u.nonce,d.decision_id,
     b.first_message_id,b.original_not_before
    FROM notices n LEFT JOIN campaign_silent_watermarks w ON w.campaign_id=n.campaign_id
    LEFT JOIN campaign_outbound_events e ON e.campaign_id=n.campaign_id
    LEFT JOIN outbound_evidence_uses u ON u.campaign_id=n.campaign_id
    LEFT JOIN outbound_manual_decisions d ON d.campaign_id=n.campaign_id
    LEFT JOIN automatic_intake_boundaries b ON b.campaign_id=n.campaign_id WHERE 0`).all();
}

async function outbox(db: D1Database, campaignId: string, table: "notices" | "daily_reports"): Promise<OutboxCounts> {
  const state = table === "notices" ? "state" : "status";
  const result = await db.prepare(`SELECT
    COALESCE(SUM(${state}='PENDING'),0) AS pending,
    COALESCE(SUM(${state}='SENDING'),0) AS sending,
    COALESCE(SUM(${state}='UNCERTAIN'),0) AS uncertain,
    COALESCE(SUM(${state}='FAILED_KNOWN'),0) AS failed,
    COALESCE(SUM(publication_hold=1 AND ${state}<>'SENT'),0) AS held
    FROM ${table} WHERE campaign_id=?`).bind(campaignId).first<OutboxCounts>();
  if (!result) throw new Error("Outbox unavailable");
  return result;
}

async function inspect(db: D1Database, config: Config) {
  const id = config.campaignId;
  const [summary, recovery, reports, notices, heartbeat, reviews, membership, silence, boundaries, aliases, control, activity] = await Promise.all([
    totals(db, id),
    db.prepare("SELECT restored_at,backup_at FROM recovery_state WHERE campaign_id=? AND reconciled_at IS NULL")
      .bind(id).first<{ restored_at: number; backup_at: number }>(),
    outbox(db, id, "daily_reports"),
    outbox(db, id, "notices"),
    db.prepare("SELECT last_cron_at,last_webhook_at FROM system_heartbeat WHERE campaign_id=?")
      .bind(id).first<{ last_cron_at: number | null; last_webhook_at: number | null }>(),
    db.prepare("SELECT COUNT(*) AS count FROM contributions WHERE campaign_id=? AND source_state='REVIEW' AND override_amount IS NULL")
      .bind(id).first<{ count: number }>(),
    db.prepare(`SELECT chat_id,status,can_send_messages FROM bot_membership m WHERE campaign_id=?
      AND NOT EXISTS(SELECT 1 FROM operational_events e WHERE e.campaign_id=m.campaign_id
        AND e.kind='CHAT_MIGRATION' AND json_extract(e.detail,'$.oldId')=m.chat_id)`)
      .bind(id).all<{ chat_id: number; status: string; can_send_messages: number | null }>(),
    silenceState(db, id),
    db.prepare(`SELECT a.chat_id FROM chat_aliases a WHERE a.campaign_id=?
      AND NOT EXISTS(SELECT 1 FROM automatic_intake_boundaries b WHERE b.campaign_id=a.campaign_id AND b.chat_id=a.chat_id)
      ORDER BY a.chat_id`).bind(id).all<{ chat_id: number }>(),
    db.prepare("SELECT chat_id FROM chat_aliases WHERE campaign_id=? ORDER BY chat_id").bind(id).all<{ chat_id: number }>(),
    db.prepare("SELECT state,generation FROM campaign_outbound_control WHERE campaign_id=?")
      .bind(id).first<{ state: "OPEN" | "STOPPED"; generation: number }>(),
    db.prepare(`SELECT
      (SELECT COUNT(*) FROM telegram_outbound_invocations WHERE campaign_id=? AND state='OPEN') AS openInvocations,
      (SELECT COUNT(*) FROM telegram_outbound_attempts WHERE campaign_id=? AND (state='UNCERTAIN' OR completed_at IS NULL)) AS unresolvedAttempts`)
      .bind(id, id).first<{ openInvocations: number; unresolvedAttempts: number }>(),
  ]);
  if (!summary || !reviews || !activity) throw new Error("Health state unavailable");
  const missingAliases = config.allowedChatIds.filter(chat => !aliases.results.some(row => row.chat_id === chat));
  const missingAccess = membership.results.filter(row => ["left", "kicked"].includes(row.status) || row.can_send_messages === 0);
  const blockers = [
    ...(!control ? ["outbound_control_missing"] : control.state !== "OPEN" ? ["outbound_stopped"] : []),
    ...(activity.openInvocations ? ["open_invocations"] : []),
    ...(activity.unresolvedAttempts ? ["unresolved_attempts"] : []),
    ...(reports.sending || notices.sending ? ["outbox_sending"] : []),
    ...(reports.uncertain || notices.uncertain ? ["outbox_uncertain"] : []),
    ...(reports.failed || notices.failed ? ["outbox_failed"] : []),
    ...(reports.held || notices.held ? ["outbox_held"] : []),
    ...(recovery ? ["recovery_pending"] : []),
    ...(reviews.count ? ["reviews_pending"] : []),
    ...(missingAccess.length ? ["missing_access"] : []),
    ...(boundaries.results.length ? ["missing_intake_boundaries"] : []),
    ...(missingAliases.length ? ["missing_configured_aliases"] : []),
    ...(silence.silent ? ["silent"] : []),
  ];
  return {
    status: blockers.length ? "degraded" : "ok", ready: blockers.length === 0,
    readiness: { ...scope, blockers },
    campaign: id, total: summary, silent: Boolean(silence.silent),
    missingIntakeBoundaries: boundaries.results, missingConfiguredAliases: missingAliases,
    unresolvedReports: reports.uncertain + reports.failed, unresolvedNotices: notices.uncertain + notices.failed,
    reviews: reviews.count, recoveryPending: recovery !== null, recovery, missingAccess,
    lastCronAt: heartbeat?.last_cron_at ?? null, lastEventAt: heartbeat?.last_webhook_at ?? null,
    outbound: { state: control?.state ?? "MISSING", generation: control?.generation ?? null, ...activity },
    outbox: { reports, notices },
  };
}

/** Observations only: never enroll, bootstrap, reconcile, schedule or send. */
export async function health(env: Env): Promise<Response> {
  try {
    const config = getConfig(env);
    await campaign(env.DB, config);
    return Response.json(await inspect(env.DB, config), { headers });
  } catch {
    // Identity, schema and configuration errors must not disclose rows or secrets.
    return Response.json({ status: "unavailable", ready: false,
      readiness: { ...scope, blockers: ["local_state_unavailable"] } }, { status: 503, headers });
  }
}
