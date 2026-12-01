import type { Config } from "./types";
import {
  answerTelegramCallbackTransport,
  resolveTelegramGroupTransport,
  sendTelegramMessage,
  type CallbackTransportResult,
  type ReplyMarkup,
  type SendResult,
} from "./telegram";

export type OutboundOperation = "NOTICE" | "REPORT" | "CALLBACK_ACK" | "CHAT_LOOKUP";
export type OutboundTrigger = "WEBHOOK" | "SCHEDULED" | "LOCAL";

export interface OutboundInvocation {
  invocationId: string;
  campaignId: string;
  generation: number;
  triggerKind: OutboundTrigger;
}

export interface OutboundDescriptor {
  operation: OutboundOperation;
  businessKey: string;
  invocationId: string;
  generation: number;
  claimToken?: string;
  targetChatId?: number;
}

export interface OutboundAdmissionCondition {
  /** Static SQL composed by the caller from reviewed predicates; never user input. */
  sql: string;
  values: (string | number | null)[];
}

export type GatedSendResult = SendResult | { state: "BLOCKED"; error: "Outbound STOP is active or this invocation is stale" };
export type CallbackResult =
  | { state: "ACKED" }
  | { state: "FAILED_KNOWN"; error: string }
  | { state: "UNCERTAIN"; error: string }
  | { state: "BLOCKED" };

const blocked: GatedSendResult = { state: "BLOCKED", error: "Outbound STOP is active or this invocation is stale" };
const receiptPattern = /^[a-f0-9]{64}$/i;
const noncePattern = /^[A-Za-z0-9_-]{16,100}$/;

export async function outboundControlState(db: D1Database, campaignId: string): Promise<"OPEN" | "STOPPED" | "MISSING"> {
  const row = await db.prepare("SELECT state FROM campaign_outbound_control WHERE campaign_id=?")
    .bind(campaignId).first<{ state: "OPEN" | "STOPPED" }>();
  return row?.state ?? "MISSING";
}

export async function isOutboundOpen(db: D1Database, campaignId: string): Promise<boolean> {
  return (await outboundControlState(db, campaignId)) === "OPEN";
}

export async function beginOutboundInvocation(
  db: D1Database,
  config: Config,
  triggerKind: OutboundTrigger,
  invocationId: string = crypto.randomUUID(),
  startedAt = Date.now(),
  eventKey: string | null = null,
  updateId: number | null = null,
): Promise<OutboundInvocation> {
  const inserted = await db.prepare(`INSERT INTO telegram_outbound_invocations
      (invocation_id,campaign_id,trigger_kind,generation,state,outcome,started_at,event_key,update_id)
    SELECT ?,campaign_id,?,generation,'OPEN','OPEN',?,?,? FROM campaign_outbound_control
    WHERE campaign_id=? RETURNING generation`)
    .bind(invocationId, triggerKind, startedAt, eventKey, updateId, config.campaignId)
    .first<{ generation: number }>();
  if (!inserted) throw new Error("Outbound campaign control is missing");
  return { invocationId, campaignId: config.campaignId, generation: inserted.generation, triggerKind };
}

export async function correlateOutboundInvocation(
  db: D1Database,
  invocation: OutboundInvocation,
  eventKey: string,
  updateId: number | null,
): Promise<void> {
  await db.prepare(`UPDATE telegram_outbound_invocations SET event_key=?,update_id=?
    WHERE invocation_id=? AND campaign_id=? AND state='OPEN' AND event_key IS NULL`)
    .bind(eventKey, updateId, invocation.invocationId, invocation.campaignId).run();
}

export async function finishOutboundInvocation(
  db: D1Database,
  invocation: OutboundInvocation,
  now = Date.now(),
  handlerError = false,
  taskError = false,
  companion: D1PreparedStatement[] = [],
): Promise<boolean> {
  const statement = db.prepare(`UPDATE telegram_outbound_invocations SET state='COMPLETE',
      outcome=CASE
        WHEN ?=1 THEN 'HANDLER_ERROR'
        WHEN ?=1 THEN 'TASK_ERROR'
        WHEN EXISTS(SELECT 1 FROM telegram_outbound_attempts a WHERE a.invocation_id=telegram_outbound_invocations.invocation_id AND a.state='UNCERTAIN') THEN 'UNCERTAIN'
        WHEN EXISTS(SELECT 1 FROM telegram_outbound_attempts a WHERE a.invocation_id=telegram_outbound_invocations.invocation_id AND a.state='SENT') THEN 'SENT'
        WHEN EXISTS(SELECT 1 FROM telegram_outbound_attempts a WHERE a.invocation_id=telegram_outbound_invocations.invocation_id AND a.state='ACKED') THEN 'ACKED'
        WHEN EXISTS(SELECT 1 FROM telegram_outbound_attempts a WHERE a.invocation_id=telegram_outbound_invocations.invocation_id
          AND a.result_code='KNOWN_LOCAL_NON_SEND' AND a.transport_started_at IS NULL)
          AND NOT EXISTS(SELECT 1 FROM telegram_outbound_attempts a WHERE a.invocation_id=telegram_outbound_invocations.invocation_id
            AND a.transport_started_at IS NOT NULL) THEN 'ADMITTED_NO_HTTP'
        WHEN EXISTS(SELECT 1 FROM telegram_outbound_attempts a WHERE a.invocation_id=telegram_outbound_invocations.invocation_id AND a.state='FAILED_KNOWN') THEN 'FAILED_KNOWN'
        WHEN EXISTS(SELECT 1 FROM telegram_outbound_attempts a WHERE a.invocation_id=telegram_outbound_invocations.invocation_id) THEN 'ADMITTED_NO_HTTP'
        ELSE 'NO_ADMISSION' END,
      completed_at=?
    WHERE invocation_id=? AND campaign_id=? AND state='OPEN'
      AND NOT EXISTS(SELECT 1 FROM telegram_outbound_attempts a WHERE a.invocation_id=telegram_outbound_invocations.invocation_id
        AND (a.completed_at IS NULL OR a.transport_state IN ('ADMITTED','HTTP_STARTED')))`)
    .bind(Number(handlerError), Number(taskError), now, invocation.invocationId, invocation.campaignId);
  const result = await db.batch([...companion, statement]);
  return (result[result.length - 1]?.meta.changes ?? 0) === 1;
}

export class OutboundInvocationTracker {
  private pending = 0;
  private handlerFinished = false;
  private handlerError = false;
  private taskError = false;
  private completionAttempted = false;

  constructor(private readonly db: D1Database, readonly invocation: OutboundInvocation) {}

  defer(task: Promise<unknown>, context: ExecutionContext): void {
    this.pending++;
    const tracked = Promise.resolve(task).then(
      () => undefined,
      () => { this.taskError = true; },
    ).finally(async () => {
      this.pending--;
      await this.completeIfReady();
    });
    context.waitUntil(tracked);
  }

  async finishHandler(error = false): Promise<void> {
    this.handlerFinished = true;
    this.handlerError ||= error;
    await this.completeIfReady();
  }

  private async completeIfReady(): Promise<void> {
    if (!this.handlerFinished || this.pending > 0 || this.completionAttempted) return;
    this.completionAttempted = true;
    await finishOutboundInvocation(this.db, this.invocation, Date.now(), this.handlerError, this.taskError);
  }
}

/** Idempotent by Telegram update/event key, including after a later reopen. */
export async function stopOutbound(db: D1Database, campaignId: string, actorId: number, eventKey: string, now = Date.now()): Promise<void> {
  const eventId = `outbound-stop:${eventKey}`;
  await db.batch([
    db.prepare(`UPDATE campaign_outbound_control SET state='STOPPED',
      generation=generation+1,last_transition_id=?,last_receipt_nonce=NULL,updated_at=?,updated_by=?,reason='Emergency outbound STOP'
      WHERE campaign_id=? AND state='OPEN'
        AND NOT EXISTS(SELECT 1 FROM campaign_outbound_events WHERE event_id=? AND campaign_id=?)`)
      .bind(eventId, now, actorId, campaignId, eventId, campaignId),
    db.prepare(`UPDATE notices SET publication_hold=1
      WHERE campaign_id=? AND state='PENDING' AND publication_hold=0
        AND EXISTS(SELECT 1 FROM campaign_outbound_control c WHERE c.campaign_id=notices.campaign_id
          AND c.state='STOPPED' AND c.last_transition_id=?)`)
      .bind(campaignId, eventId),
    db.prepare(`UPDATE daily_reports SET publication_hold=1,updated_at=?
      WHERE campaign_id=? AND (status='PENDING' OR (status='FAILED_KNOWN' AND retry_after IS NOT NULL)) AND publication_hold=0
        AND EXISTS(SELECT 1 FROM campaign_outbound_control c WHERE c.campaign_id=daily_reports.campaign_id
          AND c.state='STOPPED' AND c.last_transition_id=?)`)
      .bind(now, campaignId, eventId),
    db.prepare(`INSERT INTO campaign_outbound_events
      (event_id,campaign_id,action,generation,actor_id,detail,created_at)
      SELECT ?,campaign_id,'STOP',generation,?,'Emergency outbound STOP; pending and retryable work held',?
      FROM campaign_outbound_control WHERE campaign_id=? AND last_transition_id=?
      ON CONFLICT(event_id) DO NOTHING`)
      .bind(eventId, actorId, now, campaignId, eventId),
  ]);
}

const unresolvedAttemptSql = (control: string) => `EXISTS (SELECT 1 FROM telegram_outbound_attempts a
  WHERE a.campaign_id=${control}.campaign_id AND (a.state='UNCERTAIN' OR a.completed_at IS NULL))`;
const activeInvocationSql = (control: string) => `EXISTS (SELECT 1 FROM telegram_outbound_invocations i
  WHERE i.campaign_id=${control}.campaign_id AND i.state='OPEN')`;
const unreconciledOutboxSql = (control: string) => `
  EXISTS (SELECT 1 FROM notices n WHERE n.campaign_id=${control}.campaign_id
    AND (n.state IN ('SENDING','UNCERTAIN') OR (n.state='PENDING' AND n.publication_hold=0)))
  OR EXISTS (SELECT 1 FROM daily_reports r WHERE r.campaign_id=${control}.campaign_id
    AND (r.status IN ('SENDING','UNCERTAIN') OR ((r.status='PENDING' OR (r.status='FAILED_KNOWN' AND r.retry_after IS NOT NULL))
      AND r.publication_hold=0)))`;

export interface DrainReopenEvidence {
  kind: "DRAIN_REOPEN";
  version: 1;
  campaignId: string;
  databaseId: string;
  botId: number;
  stopEventId: string;
  generation: number;
  evidenceSha256: string;
  telegramPendingCount: 0;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
}

export interface AttemptResolutionEvidence {
  kind: "ATTEMPT_RESOLUTION";
  version: 1;
  campaignId: string;
  databaseId: string;
  botId: number;
  attemptId: string;
  operation: OutboundOperation;
  invocationId: string;
  claimToken: string | null;
  generation: number;
  state: "SENT" | "ACKED" | "FAILED_KNOWN";
  messageId: number | null;
  evidenceSha256: string;
  invocationTerminal: true;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
}

export interface InvocationCompletionEvidence {
  kind: "INVOCATION_COMPLETION";
  version: 1;
  campaignId: string;
  databaseId: string;
  botId: number;
  invocationId: string;
  generation: number;
  evidenceSha256: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
}

type SignedEvidence = DrainReopenEvidence | AttemptResolutionEvidence | InvocationCompletionEvidence;

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - value.length % 4) % 4);
    return new Uint8Array(Uint8Array.from(atob(padded), character => character.charCodeAt(0))) as Uint8Array<ArrayBuffer>;
  } catch { return null; }
}

function exactKeys(payload: Record<string, unknown>, expected: string[]): boolean {
  return Object.keys(payload).sort().join("\0") === [...expected].sort().join("\0");
}

function validateCommonEvidence(value: Record<string, unknown>): boolean {
  return value.version === 1 && typeof value.campaignId === "string"
    && typeof value.databaseId === "string" && Number.isSafeInteger(value.botId)
    && typeof value.nonce === "string" && noncePattern.test(value.nonce)
    && typeof value.evidenceSha256 === "string" && receiptPattern.test(value.evidenceSha256)
    && Number.isSafeInteger(value.issuedAt) && Number.isSafeInteger(value.expiresAt)
    && (value.expiresAt as number) > (value.issuedAt as number)
    && (value.expiresAt as number) - (value.issuedAt as number) <= 3_600_000;
}

async function verifyEvidence(
  config: Config,
  token: string,
  kind: SignedEvidence["kind"],
  keys: string[],
  now: number,
): Promise<{ evidence: Record<string, unknown>; payloadSha256: string } | null> {
  if (!config.outboundEvidencePublicKey || token.length > 8192) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const payloadBytes = decodeBase64Url(parts[0]!);
  const signature = decodeBase64Url(parts[1]!);
  const publicKey = decodeBase64Url(config.outboundEvidencePublicKey);
  if (!payloadBytes || !signature || signature.length !== 64 || !publicKey || publicKey.length !== 32) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const evidence = parsed as Record<string, unknown>;
    if (evidence.kind !== kind || !exactKeys(evidence, keys) || !validateCommonEvidence(evidence)
      || (evidence.issuedAt as number) > now || (evidence.expiresAt as number) < now) return null;
    const verificationKey = await crypto.subtle.importKey("raw", publicKey, "Ed25519" as AlgorithmIdentifier, false, ["verify"]);
    if (!await crypto.subtle.verify("Ed25519" as AlgorithmIdentifier, verificationKey, signature, payloadBytes)) return null;
    const digest = await crypto.subtle.digest("SHA-256", payloadBytes);
    const payloadSha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    return { evidence, payloadSha256 };
  } catch { return null; }
}

function deploymentIdentity(config: Config): { databaseId: string; botId: number; table: string } | null {
  if (!config.deployment) return null;
  return {
    databaseId: config.deployment.databaseId,
    botId: config.deployment.botId,
    table: config.deployment.environment === "production" ? "production_deployment_identity" : "deployment_identity",
  };
}

async function appendDeniedReopen(db: D1Database, campaignId: string, actorId: number, eventKey: string, now: number): Promise<void> {
  await db.prepare(`INSERT INTO campaign_outbound_events
    (event_id,campaign_id,action,generation,actor_id,detail,created_at)
    SELECT ?,campaign_id,'REOPEN_DENIED',generation,?,'Missing, expired, reused, or mismatched signed drain evidence',?
    FROM campaign_outbound_control WHERE campaign_id=? ON CONFLICT(event_id) DO NOTHING`)
    .bind(`outbound-reopen-denied:${eventKey}`, actorId, now, campaignId).run();
}

/** The signed token is issued by a separate drain authority and is bound to this exact STOP generation. */
export async function reopenOutbound(
  db: D1Database,
  config: Config,
  actorId: number,
  eventKey: string,
  token: string,
  now = Date.now(),
): Promise<boolean> {
  const keys = ["kind", "version", "campaignId", "databaseId", "botId", "stopEventId", "generation",
    "evidenceSha256", "telegramPendingCount", "nonce", "issuedAt", "expiresAt"];
  const verified = await verifyEvidence(config, token, "DRAIN_REOPEN", keys, now);
  const identity = deploymentIdentity(config);
  if (!verified || !identity) {
    await appendDeniedReopen(db, config.campaignId, actorId, eventKey, now);
    return false;
  }
  const e = verified.evidence;
  if (e.campaignId !== config.campaignId || e.databaseId !== identity.databaseId || e.botId !== identity.botId
    || typeof e.stopEventId !== "string" || !Number.isSafeInteger(e.generation) || e.telegramPendingCount !== 0) {
    await appendDeniedReopen(db, config.campaignId, actorId, eventKey, now);
    return false;
  }
  const eventId = `outbound-reopen:${eventKey}`;
  const result = await db.batch([
    db.prepare(`INSERT INTO outbound_evidence_uses
      (nonce,campaign_id,kind,event_key,stop_event_id,generation,evidence_sha256,payload_sha256,used_at)
      SELECT ?,c.campaign_id,'DRAIN_REOPEN',?,?,c.generation,?,?,?
      FROM campaign_outbound_control c JOIN ${identity.table} d ON d.singleton=1
      WHERE c.campaign_id=? AND c.state='STOPPED' AND c.last_transition_id=? AND c.generation=?
        AND d.environment=? AND d.database_id=? AND d.campaign_id=? AND d.bot_id=?
        AND NOT ${activeInvocationSql("c")} AND NOT ${unresolvedAttemptSql("c")} AND NOT (${unreconciledOutboxSql("c")})
      ON CONFLICT(nonce) DO NOTHING`)
      .bind(e.nonce as string, eventKey, e.stopEventId, e.evidenceSha256 as string, verified.payloadSha256, now,
        config.campaignId, e.stopEventId, e.generation, config.deployment!.environment, identity.databaseId,
        config.campaignId, identity.botId),
    db.prepare(`INSERT INTO campaign_outbound_events
      (event_id,campaign_id,action,generation,actor_id,receipt_sha256,queue_pending_count,detail,created_at)
      SELECT ?,campaign_id,'REOPEN',generation+1,?,?,0,'Signed drain evidence accepted',?
      FROM outbound_evidence_uses WHERE nonce=? AND campaign_id=? AND kind='DRAIN_REOPEN' AND event_key=?
      ON CONFLICT(event_id) DO NOTHING`)
      .bind(eventId, actorId, e.evidenceSha256 as string, now, e.nonce as string, config.campaignId, eventKey),
    db.prepare(`UPDATE campaign_outbound_control SET state='OPEN',generation=generation+1,last_transition_id=?,
      last_receipt_nonce=?,updated_at=?,updated_by=?,reason='Reopened with signed drain reconciliation'
      WHERE campaign_id=? AND state='STOPPED' AND last_transition_id=? AND generation=?
        AND EXISTS(SELECT 1 FROM outbound_evidence_uses u WHERE u.nonce=? AND u.campaign_id=?
          AND u.kind='DRAIN_REOPEN' AND u.stop_event_id=? AND u.generation=?)
        AND EXISTS(SELECT 1 FROM campaign_outbound_events e WHERE e.event_id=? AND e.campaign_id=?
          AND e.action='REOPEN' AND e.generation=campaign_outbound_control.generation+1)`)
      .bind(eventId, e.nonce as string, now, actorId, config.campaignId, e.stopEventId, e.generation,
        e.nonce as string, config.campaignId, e.stopEventId, e.generation, eventId, config.campaignId),
  ]);
  if ((result[2]?.meta.changes ?? 0) === 1) return true;
  await appendDeniedReopen(db, config.campaignId, actorId, eventKey, now);
  return false;
}

export async function admitOutboundAttempt(
  db: D1Database,
  config: Config,
  descriptor: OutboundDescriptor,
  condition?: OutboundAdmissionCondition,
  now = Date.now(),
): Promise<string | null> {
  const statement = outboundAdmissionStatement(db, config, descriptor, condition, now);
  const admitted = await statement.first<{ attempt_id: string }>();
  return admitted?.attempt_id ?? null;
}

/** Build the guarded insert so an outbox claim and its attempt can share one D1 batch. */
export function outboundAdmissionStatement(
  db: D1Database,
  config: Config,
  descriptor: OutboundDescriptor,
  condition?: OutboundAdmissionCondition,
  now = Date.now(),
): D1PreparedStatement {
  const attemptId = crypto.randomUUID();
  const targetSql = descriptor.operation === "REPORT"
    ? `(SELECT r.target_chat_id FROM daily_reports r WHERE r.campaign_id=c.campaign_id AND r.day=? AND r.attempt_token=?)`
    : descriptor.operation === "NOTICE"
      ? `(SELECT n.chat_id FROM notices n WHERE n.campaign_id=c.campaign_id AND n.notice_key=? AND n.claim_token=?)`
      : `?`;
  const targetValues = descriptor.operation === "REPORT" || descriptor.operation === "NOTICE"
    ? [descriptor.businessKey, descriptor.claimToken ?? null]
    : [descriptor.targetChatId ?? null];
  return db.prepare(`INSERT INTO telegram_outbound_attempts
        (attempt_id,campaign_id,operation,business_key,invocation_id,outbox_claim_token,target_chat_id,
         gate_generation,state,transport_state,admitted_at)
      SELECT ?,c.campaign_id,?,?,?,?,${targetSql},c.generation,'UNCERTAIN','ADMITTED',?
      FROM campaign_outbound_control c JOIN telegram_outbound_invocations i
        ON i.invocation_id=? AND i.campaign_id=c.campaign_id
      WHERE c.campaign_id=? AND c.state='OPEN' AND c.generation=?
        AND i.state='OPEN' AND i.generation=c.generation
        AND NOT EXISTS (SELECT 1 FROM telegram_outbound_attempts a WHERE a.campaign_id=c.campaign_id
          AND a.operation=? AND a.business_key=? AND (a.state='UNCERTAIN' OR a.operation='CALLBACK_ACK'))
        ${condition ? `AND (${condition.sql})` : ""}
      RETURNING attempt_id`)
      .bind(attemptId, descriptor.operation, descriptor.businessKey, descriptor.invocationId,
      descriptor.claimToken ?? null, ...targetValues, now, descriptor.invocationId,
        config.campaignId, descriptor.generation, descriptor.operation, descriptor.businessKey,
      ...(condition?.values ?? []))
  ;
}

async function startOutboundTransport(db: D1Database, campaignId: string, attemptId: string, now = Date.now()): Promise<boolean> {
  const result = await db.prepare(`UPDATE telegram_outbound_attempts SET transport_state='HTTP_STARTED',transport_started_at=?
    WHERE attempt_id=? AND campaign_id=? AND state='UNCERTAIN' AND transport_state='ADMITTED' AND completed_at IS NULL
      AND EXISTS(SELECT 1 FROM campaign_outbound_control c JOIN telegram_outbound_invocations i
        ON i.invocation_id=telegram_outbound_attempts.invocation_id AND i.campaign_id=c.campaign_id
        WHERE c.campaign_id=telegram_outbound_attempts.campaign_id AND c.state='OPEN'
          AND c.generation=telegram_outbound_attempts.gate_generation AND i.state='OPEN'
          AND i.generation=telegram_outbound_attempts.gate_generation)`)
    .bind(now, attemptId, campaignId).run();
  return result.meta.changes === 1;
}

async function finishOutboundAttempt(
  db: D1Database,
  campaignId: string,
  attemptId: string,
  descriptor: OutboundDescriptor,
  result: SendResult | CallbackTransportResult,
  now: number,
  heldBeforeHttp = false,
): Promise<boolean> {
  const messageId = result.state === "SENT" ? result.messageId : undefined;
  const code = safeResultCode(result);
  const error = result.state === "SENT" || result.state === "ACKED" ? null : result.error;
  const retryAfter = result.state === "FAILED_KNOWN" && "retryAfterSeconds" in result && result.retryAfterSeconds !== undefined
    ? now + Math.max(result.retryAfterSeconds, 1) * 1000 : null;
  // This safe correlation is the recovery copy for the narrow crash window after Telegram
  // accepted a message but before D1 finalized the outbox batch. It contains no body or token.
  console.info("Telegram outbound result", JSON.stringify({ attemptId, invocationId: descriptor.invocationId,
    campaignId, generation: descriptor.generation, operation: descriptor.operation,
    businessKey: descriptor.businessKey, outcome: result.state, messageId: messageId ?? null }));
  const activeAttempt = `EXISTS(SELECT 1 FROM telegram_outbound_attempts a
    WHERE a.attempt_id=? AND a.campaign_id=? AND a.operation=? AND a.business_key=?
      AND a.outbox_claim_token IS ? AND a.invocation_id=? AND a.gate_generation=?
      AND a.state='UNCERTAIN' AND a.completed_at IS NULL AND a.transport_state IN ('ADMITTED','HTTP_STARTED'))`;
  const statement = descriptor.operation === "NOTICE"
    ? db.prepare(`UPDATE notices SET state=?,sent_message_id=?,last_error=?,claim_token=NULL,claimed_at=NULL,
        publication_hold=CASE WHEN ?=1 OR EXISTS(SELECT 1 FROM campaign_outbound_control c
          WHERE c.campaign_id=notices.campaign_id AND (c.state='STOPPED' OR c.generation<>?)) THEN 1 ELSE publication_hold END
      WHERE notice_key=? AND campaign_id=? AND state IN ('SENDING','UNCERTAIN') AND claim_token=? AND ${activeAttempt}`)
      .bind(heldBeforeHttp ? "PENDING" : result.state, heldBeforeHttp ? null : messageId ?? null,
        heldBeforeHttp ? error : error, Number(heldBeforeHttp), descriptor.generation,
        descriptor.businessKey, campaignId, descriptor.claimToken!, attemptId, campaignId, descriptor.operation,
        descriptor.businessKey, descriptor.claimToken ?? null, descriptor.invocationId, descriptor.generation)
    : descriptor.operation === "REPORT"
      ? db.prepare(`UPDATE daily_reports SET status=?,telegram_message_id=?,last_error=?,attempt_token=NULL,lease_until=NULL,
          retry_after=?,updated_at=?,publication_hold=CASE WHEN ?=1 OR EXISTS(SELECT 1 FROM campaign_outbound_control c
            WHERE c.campaign_id=daily_reports.campaign_id AND (c.state='STOPPED' OR c.generation<>?))
            THEN 1 ELSE publication_hold END
        WHERE campaign_id=? AND day=? AND status IN ('SENDING','UNCERTAIN') AND attempt_token=? AND ${activeAttempt}`)
        .bind(heldBeforeHttp ? "PENDING" : result.state, heldBeforeHttp ? null : messageId ?? null, error,
          heldBeforeHttp ? null : retryAfter, now, Number(heldBeforeHttp), descriptor.generation,
          campaignId, descriptor.businessKey, descriptor.claimToken!, attemptId, campaignId, descriptor.operation,
          descriptor.businessKey, descriptor.claimToken ?? null, descriptor.invocationId, descriptor.generation)
      : null;
  const finish = db.prepare(`UPDATE telegram_outbound_attempts SET state=?,transport_state='FINISHED',completed_at=?,
      telegram_message_id=?,result_code=?
    WHERE attempt_id=? AND campaign_id=? AND operation=? AND business_key=? AND outbox_claim_token IS ?
      AND invocation_id=? AND gate_generation=? AND state='UNCERTAIN' AND completed_at IS NULL
      AND transport_state IN ('ADMITTED','HTTP_STARTED')`)
    .bind(result.state, now, messageId ?? null, code, attemptId, campaignId, descriptor.operation,
      descriptor.businessKey, descriptor.claimToken ?? null, descriptor.invocationId, descriptor.generation);
  const statements = statement ? [statement, finish] : [finish];
  const rows = await db.batch(statements);
  return statement
    ? (rows[0]?.meta.changes ?? 0) === 1 && (rows[1]?.meta.changes ?? 0) === 1
    : (rows[0]?.meta.changes ?? 0) === 1;
}

function safeResultCode(result: SendResult | CallbackTransportResult): string {
  if (result.state === "SENT") return "TELEGRAM_MESSAGE_ACCEPTED";
  if (result.state === "ACKED") return "TELEGRAM_API_ACCEPTED";
  if (result.state === "FAILED_KNOWN") {
    const code = /\((\d{3})\)/.exec(result.error)?.[1];
    return code ? `TELEGRAM_REJECTED_${code}` : "KNOWN_LOCAL_NON_SEND";
  }
  return "TELEGRAM_OUTCOME_UNCERTAIN";
}

function isInvocation(value: OutboundInvocation | string | undefined): value is OutboundInvocation {
  return typeof value === "object" && value !== null;
}

async function acquireInvocation(
  db: D1Database,
  config: Config,
  value: OutboundInvocation | string | undefined,
): Promise<{ invocation: OutboundInvocation; owned: boolean }> {
  if (isInvocation(value)) return { invocation: value, owned: false };
  return { invocation: await beginOutboundInvocation(db, config, "LOCAL", typeof value === "string" ? value : undefined), owned: true };
}

export async function sendCampaignTelegramMessage(
  db: D1Database,
  config: Config,
  token: string,
  descriptor: OutboundDescriptor,
  chatId: string | number,
  text: string,
  replyToMessageId?: number,
  replyMarkup?: ReplyMarkup,
  transport: typeof sendTelegramMessage = sendTelegramMessage,
  condition?: OutboundAdmissionCondition,
): Promise<GatedSendResult> {
  if (!token) return { state: "FAILED_KNOWN", error: "BOT_TOKEN is not configured" };
  const attemptId = await admitOutboundAttempt(db, config, descriptor, condition);
  if (!attemptId) return blocked;
  return sendAdmittedCampaignTelegramMessage(db, config, token, descriptor, attemptId, chatId, text,
    replyToMessageId, replyMarkup, transport);
}

export async function sendAdmittedCampaignTelegramMessage(
  db: D1Database,
  config: Config,
  token: string,
  descriptor: OutboundDescriptor,
  attemptId: string,
  chatId: string | number,
  text: string,
  replyToMessageId?: number,
  replyMarkup?: ReplyMarkup,
  transport: typeof sendTelegramMessage = sendTelegramMessage,
  completedAt: number | (() => number) = Date.now,
): Promise<GatedSendResult> {
  if (!token) {
    const missingToken: SendResult = { state: "FAILED_KNOWN", error: "BOT_TOKEN is not configured" };
    let saved = false;
    try { saved = await finishOutboundAttempt(db, config.campaignId, attemptId, descriptor, missingToken, Date.now(), true); }
    catch { saved = false; }
    return saved ? missingToken : { state: "UNCERTAIN", error: "Missing-token refusal could not be durably recorded" };
  }
  if (!await startOutboundTransport(db, config.campaignId, attemptId)) {
    const refused: SendResult = { state: "FAILED_KNOWN", error: "STOP or invocation generation changed before HTTP" };
    let saved = false;
    try { saved = await finishOutboundAttempt(db, config.campaignId, attemptId, descriptor, refused, Date.now(), true); }
    catch { saved = false; }
    return saved ? blocked : { state: "UNCERTAIN", error: "Pre-HTTP refusal could not be durably recorded" };
  }
  let result: SendResult;
  try { result = await transport(token, chatId, text, replyToMessageId, replyMarkup); }
  catch { result = { state: "UNCERTAIN", error: "Telegram result could not be verified" }; }
  const finishedAt = typeof completedAt === "function" ? completedAt() : completedAt;
  let terminal = false;
  try { terminal = await finishOutboundAttempt(db, config.campaignId, attemptId, descriptor, result, finishedAt); }
  catch { terminal = false; }
  return terminal ? result : { state: "UNCERTAIN", error: "Telegram result could not be durably recorded" };
}

export async function answerCampaignTelegramCallback(
  db: D1Database,
  config: Config,
  token: string,
  callbackId: string,
  suppliedInvocation?: OutboundInvocation | string,
): Promise<CallbackResult> {
  const { invocation, owned } = await acquireInvocation(db, config, suppliedInvocation);
  try {
    if (!token) return { state: "FAILED_KNOWN", error: "BOT_TOKEN is not configured" };
    const descriptor: OutboundDescriptor = {
      operation: "CALLBACK_ACK", businessKey: callbackId, invocationId: invocation.invocationId,
      generation: invocation.generation,
    };
    const attemptId = await admitOutboundAttempt(db, config, descriptor);
    if (!attemptId) return { state: "BLOCKED" };
    if (!await startOutboundTransport(db, config.campaignId, attemptId)) {
      const refused: CallbackTransportResult = { state: "FAILED_KNOWN", error: "STOP or invocation generation changed before HTTP" };
      try { await finishOutboundAttempt(db, config.campaignId, attemptId, descriptor, refused, Date.now(), true); }
      catch { /* Incomplete durable evidence keeps the invocation open. */ }
      return { state: "BLOCKED" };
    }
    let result: CallbackTransportResult;
    try { result = await answerTelegramCallbackTransport(token, callbackId); }
    catch { result = { state: "UNCERTAIN", error: "Telegram callback acknowledgement could not be verified" }; }
    let terminal = false;
    try { terminal = await finishOutboundAttempt(db, config.campaignId, attemptId, descriptor, result, Date.now()); }
    catch { terminal = false; }
    return terminal ? result : { state: "UNCERTAIN", error: "Telegram callback result could not be durably recorded" };
  } finally {
    if (owned) await finishOutboundInvocation(db, invocation);
  }
}

export async function resolveCampaignTelegramGroup(
  db: D1Database,
  config: Config,
  token: string,
  username: string,
  suppliedInvocation: OutboundInvocation,
): Promise<number | null> {
  if (!token) return null;
  const descriptor: OutboundDescriptor = {
    operation: "CHAT_LOOKUP", businessKey: username.toLowerCase(), invocationId: suppliedInvocation.invocationId,
    generation: suppliedInvocation.generation,
  };
  const attemptId = await admitOutboundAttempt(db, config, descriptor);
  if (!attemptId) return null;
  if (!await startOutboundTransport(db, config.campaignId, attemptId)) {
    await finishOutboundAttempt(db, config.campaignId, attemptId, descriptor,
      { state: "FAILED_KNOWN", error: "STOP or invocation generation changed before HTTP" }, Date.now(), true);
    return null;
  }
  const chatId = await resolveTelegramGroupTransport(token, username);
  const outcome: CallbackTransportResult = chatId === null
    ? { state: "FAILED_KNOWN", error: "Telegram chat lookup did not verify an allowed group" }
    : { state: "ACKED" };
  const terminal = await finishOutboundAttempt(db, config.campaignId, attemptId, descriptor, outcome, Date.now());
  return terminal ? chatId : null;
}

export async function resolveOutboundAttempt(
  db: D1Database,
  config: Config,
  actorId: number,
  eventKey: string,
  token: string,
  now = Date.now(),
): Promise<boolean> {
  const keys = ["kind", "version", "campaignId", "databaseId", "botId", "attemptId", "operation", "invocationId", "claimToken",
    "generation", "state", "messageId", "evidenceSha256", "invocationTerminal", "nonce", "issuedAt", "expiresAt"];
  const verified = await verifyEvidence(config, token, "ATTEMPT_RESOLUTION", keys, now);
  const identity = deploymentIdentity(config);
  if (!verified || !identity) return false;
  const e = verified.evidence;
  if (e.campaignId !== config.campaignId || e.databaseId !== identity.databaseId || e.botId !== identity.botId
    || typeof e.attemptId !== "string" || !["NOTICE", "REPORT", "CALLBACK_ACK", "CHAT_LOOKUP"].includes(String(e.operation))
    || typeof e.invocationId !== "string"
    || (e.claimToken !== null && typeof e.claimToken !== "string") || !Number.isSafeInteger(e.generation)
    || !["SENT", "ACKED", "FAILED_KNOWN"].includes(String(e.state)) || e.invocationTerminal !== true
    || ((e.operation === "CALLBACK_ACK" || e.operation === "CHAT_LOOKUP")
      ? !["ACKED", "FAILED_KNOWN"].includes(String(e.state))
      : !["SENT", "FAILED_KNOWN"].includes(String(e.state)))
    || ((e.operation === "NOTICE" || e.operation === "REPORT") ? typeof e.claimToken !== "string" : e.claimToken !== null)
    || (e.state === "SENT" ? !Number.isSafeInteger(e.messageId) || (e.messageId as number) <= 0 : e.messageId !== null)) return false;
  const messageId = e.messageId as number | null;
  const resolvedState = e.state as "SENT" | "ACKED" | "FAILED_KNOWN";
  const nonce = e.nonce as string;
  const whereAttempt = `a.attempt_id=? AND a.campaign_id=? AND a.invocation_id=? AND a.outbox_claim_token IS ?
    AND a.gate_generation=? AND a.operation=? AND a.state='UNCERTAIN'`;
  const outbox = db.prepare(`UPDATE notices SET state=?,sent_message_id=?,last_error=?,claim_token=NULL,claimed_at=NULL,
      publication_hold=CASE WHEN EXISTS(SELECT 1 FROM campaign_outbound_control c
        WHERE c.campaign_id=notices.campaign_id AND c.state='STOPPED') THEN 1 ELSE publication_hold END,
      resolved_by=?,resolved_at=?,resolution_reason=?
    WHERE campaign_id=? AND notice_key=(SELECT a.business_key FROM telegram_outbound_attempts a WHERE ${whereAttempt})
      AND EXISTS(SELECT 1 FROM outbound_evidence_uses u WHERE u.nonce=? AND u.kind='ATTEMPT_RESOLUTION')
      AND state IN ('SENDING','UNCERTAIN','FAILED_KNOWN')`)
    .bind(resolvedState, messageId ?? null, resolvedState === "SENT" ? null : "Signed operator reconciliation",
      actorId, now, "Signed external invocation and Telegram reconciliation", config.campaignId,
      e.attemptId, config.campaignId, e.invocationId, e.claimToken, e.generation, e.operation, nonce);
  const reportOutbox = db.prepare(`UPDATE daily_reports SET status=?,telegram_message_id=?,last_error=?,attempt_token=NULL,
      lease_until=NULL,retry_after=NULL,updated_at=?,publication_hold=CASE WHEN EXISTS(SELECT 1 FROM campaign_outbound_control c
        WHERE c.campaign_id=daily_reports.campaign_id AND c.state='STOPPED') THEN 1 ELSE publication_hold END
    WHERE campaign_id=? AND day=(SELECT a.business_key FROM telegram_outbound_attempts a WHERE ${whereAttempt})
      AND EXISTS(SELECT 1 FROM outbound_evidence_uses u WHERE u.nonce=? AND u.kind='ATTEMPT_RESOLUTION')
      AND status IN ('SENDING','UNCERTAIN','FAILED_KNOWN')`)
    .bind(resolvedState, messageId ?? null, resolvedState === "SENT" ? null : "Signed operator reconciliation", now,
      config.campaignId, e.attemptId, config.campaignId, e.invocationId, e.claimToken, e.generation, e.operation, nonce);
  const attemptUpdate = db.prepare(`UPDATE telegram_outbound_attempts AS a SET state=?,transport_state='RECONCILED',
      completed_at=COALESCE(completed_at,?),telegram_message_id=?,result_code='SIGNED_OPERATOR_RECONCILIATION',
      receipt_sha256=NULL,resolution_event_key=?,resolved_by=?,resolved_at=?,resolution_reason=?
    WHERE ${whereAttempt} AND EXISTS(SELECT 1 FROM outbound_evidence_uses u WHERE u.nonce=? AND u.kind='ATTEMPT_RESOLUTION')
      AND (operation='CALLBACK_ACK' OR operation='CHAT_LOOKUP' OR EXISTS(
        SELECT 1 FROM notices n WHERE n.campaign_id=a.campaign_id
          AND n.notice_key=a.business_key AND n.state=? AND n.sent_message_id IS ?)
        OR EXISTS(SELECT 1 FROM daily_reports r WHERE r.campaign_id=a.campaign_id
          AND r.day=a.business_key AND r.status=? AND r.telegram_message_id IS ?))`)
    .bind(resolvedState, now, messageId ?? null, nonce, actorId, now, "Signed external invocation and Telegram reconciliation",
      e.attemptId, config.campaignId, e.invocationId, e.claimToken, e.generation, e.operation, nonce,
      resolvedState, messageId ?? null, resolvedState, messageId ?? null);
  const results = await db.batch([
    db.prepare(`INSERT INTO outbound_evidence_uses
      (nonce,campaign_id,kind,event_key,stop_event_id,generation,attempt_id,invocation_id,evidence_sha256,payload_sha256,used_at)
      SELECT ?,?, 'ATTEMPT_RESOLUTION',?,c.last_transition_id,?,a.attempt_id,a.invocation_id,?,?,?
      FROM telegram_outbound_attempts a JOIN campaign_outbound_control c ON c.campaign_id=a.campaign_id
      JOIN telegram_outbound_invocations i ON i.invocation_id=a.invocation_id AND i.state<>'OPEN'
      JOIN ${identity.table} d ON d.singleton=1
      WHERE ${whereAttempt} AND d.environment=? AND d.database_id=? AND d.campaign_id=? AND d.bot_id=?
        AND c.state='STOPPED' AND a.transport_state IN ('ADMITTED','HTTP_STARTED','FINISHED')
        AND NOT EXISTS(SELECT 1 FROM outbound_evidence_uses old WHERE old.nonce=?)
      ON CONFLICT(nonce) DO NOTHING`)
      .bind(nonce, config.campaignId, eventKey, e.generation, e.evidenceSha256 as string, verified.payloadSha256, now,
        e.attemptId, config.campaignId, e.invocationId, e.claimToken, e.generation, e.operation,
        config.deployment!.environment, identity.databaseId, config.campaignId, identity.botId, nonce),
    outbox,
    reportOutbox,
    attemptUpdate,
    db.prepare(`UPDATE telegram_outbound_invocations SET state='RECONCILED',outcome='EXTERNAL_RECONCILIATION',
        completed_at=COALESCE(completed_at,?),completed_by=?,completion_receipt_sha256=?
      WHERE invocation_id=? AND campaign_id=? AND generation=? AND state='OPEN'
        AND EXISTS(SELECT 1 FROM outbound_evidence_uses u WHERE u.nonce=? AND u.kind='ATTEMPT_RESOLUTION')`)
      .bind(now, actorId, e.evidenceSha256 as string, e.invocationId, config.campaignId, e.generation, nonce),
    db.prepare(`INSERT INTO campaign_outbound_events(event_id,campaign_id,action,generation,actor_id,receipt_sha256,detail,created_at)
      SELECT ?,campaign_id,'ATTEMPT_RECONCILED',generation,?,?,?,? FROM campaign_outbound_control c
      WHERE c.campaign_id=? AND EXISTS(SELECT 1 FROM telegram_outbound_attempts a
        WHERE a.attempt_id=? AND a.operation=? AND a.state=? AND a.transport_state='RECONCILED' AND a.resolution_event_key=?)
      ON CONFLICT(event_id) DO NOTHING`)
      .bind(`outbound-attempt-resolution:${nonce}`, actorId, e.evidenceSha256 as string,
        JSON.stringify({ attemptId: e.attemptId, invocationId: e.invocationId, generation: e.generation, state: resolvedState, messageId: messageId ?? null }),
        now, config.campaignId, e.attemptId, e.operation, resolvedState, nonce),
  ]);
  return (results[3]?.meta.changes ?? 0) === 1;
}

export async function resolveOutboundInvocation(
  db: D1Database,
  config: Config,
  actorId: number,
  eventKey: string,
  token: string,
  now = Date.now(),
): Promise<boolean> {
  const keys = ["kind", "version", "campaignId", "databaseId", "botId", "invocationId", "generation",
    "evidenceSha256", "nonce", "issuedAt", "expiresAt"];
  const verified = await verifyEvidence(config, token, "INVOCATION_COMPLETION", keys, now);
  const identity = deploymentIdentity(config);
  if (!verified || !identity) return false;
  const e = verified.evidence;
  if (e.campaignId !== config.campaignId || e.databaseId !== identity.databaseId || e.botId !== identity.botId
    || typeof e.invocationId !== "string" || !Number.isSafeInteger(e.generation)) return false;
  const nonce = e.nonce as string;
  const results = await db.batch([
    db.prepare(`INSERT INTO outbound_evidence_uses
      (nonce,campaign_id,kind,event_key,stop_event_id,generation,invocation_id,evidence_sha256,payload_sha256,used_at)
      SELECT ?,i.campaign_id,'INVOCATION_COMPLETION',?,c.last_transition_id,i.generation,?,?,?,?
      FROM telegram_outbound_invocations i JOIN campaign_outbound_control c ON c.campaign_id=i.campaign_id
      JOIN ${identity.table} d ON d.singleton=1
      WHERE i.invocation_id=? AND i.campaign_id=? AND i.generation=? AND i.state='OPEN' AND c.state='STOPPED'
        AND d.environment=? AND d.database_id=? AND d.campaign_id=? AND d.bot_id=?
      ON CONFLICT(nonce) DO NOTHING`)
      .bind(nonce, eventKey, e.invocationId, e.evidenceSha256 as string, verified.payloadSha256, now,
        e.invocationId, config.campaignId, e.generation, config.deployment!.environment,
        identity.databaseId, config.campaignId, identity.botId),
    db.prepare(`UPDATE telegram_outbound_invocations SET state='RECONCILED',outcome='EXTERNAL_RECONCILIATION',
        completed_at=?,completed_by=?,completion_receipt_sha256=?
      WHERE invocation_id=? AND campaign_id=? AND generation=? AND state='OPEN'
        AND EXISTS(SELECT 1 FROM outbound_evidence_uses u WHERE u.nonce=? AND u.kind='INVOCATION_COMPLETION')`)
      .bind(now, actorId, e.evidenceSha256 as string, e.invocationId, config.campaignId, e.generation, nonce),
    db.prepare(`INSERT INTO campaign_outbound_events(event_id,campaign_id,action,generation,actor_id,receipt_sha256,detail,created_at)
      SELECT ?,campaign_id,'INVOCATION_RECONCILED',generation,?,?,?,? FROM telegram_outbound_invocations
      WHERE invocation_id=? AND state='RECONCILED' AND completion_receipt_sha256=?
      ON CONFLICT(event_id) DO NOTHING`)
      .bind(`outbound-invocation-resolution:${nonce}`, actorId, e.evidenceSha256 as string,
        JSON.stringify({ invocationId: e.invocationId, generation: e.generation }), now, e.invocationId, e.evidenceSha256 as string),
  ]);
  return (results[1]?.meta.changes ?? 0) === 1;
}
