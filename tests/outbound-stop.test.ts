import { beforeAll, expect, spyOn, test } from "bun:test";
import { adjust, ingest } from "../src/core";
import { enqueueNotice, deliverNotices, handleAdmin } from "../src/admin";
import { setSilence } from "../src/controls";
import worker from "../src/worker";
import { admitOutboundAttempt, answerCampaignTelegramCallback, beginOutboundInvocation, finishOutboundInvocation,
  reopenOutbound, resolveOutboundAttempt, resolveOutboundInvocation, stopOutbound, type AttemptResolutionEvidence,
  type DrainReopenEvidence, type InvocationCompletionEvidence } from "../src/outbound";
import { decideReport, runReports } from "../src/reports";
import { createTestDb, initializeTestDb, seedIdentity, testConfig } from "./db";
import type { Config, Env } from "../src/types";

const eventDate = Date.parse("2026-11-10T10:00:00Z") / 1000;
const now = Date.parse("2026-11-21T10:00:00Z");
const databaseId = "11111111-1111-1111-1111-111111111111";
let signingKey: CryptoKey;
let signerConfig: Config;

function b64url(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join("")).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function hash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function sign(payload: Record<string, unknown>): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const signature = await crypto.subtle.sign("Ed25519", signingKey, bytes);
  return `${b64url(bytes)}.${b64url(new Uint8Array(signature))}`;
}

async function makeEvidence<T extends DrainReopenEvidence | AttemptResolutionEvidence | InvocationCompletionEvidence>(
  core: Record<string, unknown>, at = now,
): Promise<string> {
  return sign({ ...core, evidenceSha256: await hash(`verified local fixture ${crypto.randomUUID()}`),
    nonce: crypto.randomUUID(), issuedAt: at - 100, expiresAt: at + 60_000 } as unknown as T as Record<string, unknown>);
}

async function drainEvidence(db: D1Database, at = now, overrides: Partial<DrainReopenEvidence> = {}): Promise<string> {
  const control = await db.prepare("SELECT generation,last_transition_id FROM campaign_outbound_control WHERE campaign_id=?")
    .bind(testConfig.campaignId).first<{ generation: number; last_transition_id: string }>();
  return makeEvidence<DrainReopenEvidence>({ kind: "DRAIN_REOPEN", version: 1, campaignId: testConfig.campaignId,
    databaseId, botId: 123456, stopEventId: control!.last_transition_id, generation: control!.generation,
    telegramPendingCount: 0, ...overrides }, at);
}

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  signingKey = pair.privateKey;
  const publicKey = b64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  signerConfig = { ...testConfig, outboundEvidencePublicKey: publicKey,
    deployment: { environment: "test", databaseId, botId: 123456, sourceChatIds: "-1002,-1001", reportChatId: -1001 } };
});

async function fixture(config: Config = testConfig) {
  const db = await createTestDb();
  await initializeTestDb(db, config);
  return db;
}

async function deployedFixture() {
  const db = await fixture();
  await seedIdentity(db);
  const env: Env = {
    DB: db,
    DEPLOYMENT_ENV: "test",
    EXPECTED_D1_ID: databaseId,
    EXPECTED_BOT_ID: "123456",
    BOT_TOKEN: "123456:local-token",
    WEBHOOK_SECRET: "runtime-secret-1234567890",
    ADMIN_IDS: "42",
    CAMPAIGN_ID: testConfig.campaignId,
    TIMEZONE: testConfig.timezone,
    CAMPAIGN_START: testConfig.startDay,
    REPORT_TIME: testConfig.reportTime,
    GOAL: String(testConfig.goal),
    MAX_AMOUNT: String(testConfig.maxAmount),
    ALLOWED_CHAT_IDS: "-1001,-1002",
    REPORT_CHAT_ID: "-1001",
  };
  return { db, env };
}

function stopBeforeAdmission(db: D1Database, eventKey: string): D1Database {
  let stopped = false;
  return new Proxy(db, {
    get(target, property) {
      if (property === "batch") return async (statements: D1PreparedStatement[]) => {
        if (!stopped) {
          stopped = true;
          await stopOutbound(db, testConfig.campaignId, 42, eventKey, now + 1);
        }
        return target.batch(statements);
      };
      if (property !== "prepare") {
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return target.prepare.bind(target);
    },
  });
}

function pauseNoticeLeaseExpiry(db: D1Database) {
  let entered!: () => void;
  let release!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const proxied = new Proxy(db, {
    get(target, property) {
      if (property !== "prepare") {
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.includes("UPDATE notices SET state='UNCERTAIN'")) return statement;
        const wrap = (bound: D1PreparedStatement): D1PreparedStatement => new Proxy(bound, {
          get(inner, key) {
            if (key === "bind") return (...values: (string | number | null)[]) => wrap(inner.bind(...values));
            if (key === "run") return async () => { entered(); await blocked; return inner.run(); };
            const value = Reflect.get(inner, key);
            return typeof value === "function" ? value.bind(inner) : value;
          },
        });
        return wrap(statement);
      };
    },
  });
  return { db: proxied, reached, release };
}

test("STOP holds unattempted outbox while preserving contribution, zero override, audit and /silent state", async () => {
  const db = await fixture();
  await ingest(db, testConfig, { key: "p0-original", updateId: 1, chatId: -1001, messageId: 10,
    userId: 7, originalDate: eventDate, versionDate: eventDate, isEdit: false, amount: 108, state: "VALID", reason: null, now });
  await adjust(db, testConfig, { key: "p0-zero-override", actorId: 42, chatId: -1001, messageId: 10,
    amount: 0, reason: "Synthetic protected correction", now });
  await enqueueNotice(db, testConfig, "admin:p0-held", 42, "Synthetic pending notice", now);
  const before = await db.prepare("SELECT effective_amount,override_amount,last_event_key FROM contributions WHERE message_id=10").first();
  const auditBefore = await db.prepare("SELECT COUNT(*) AS n FROM admin_adjustments").first<{ n: number }>();

  await stopOutbound(db, testConfig.campaignId, 42, "stop-preserve", now + 1);
  await setSilence(db, testConfig, true, 42, "silent-on-p0", now + 2, { sentAt: now + 2, chatId: 42, messageId: 2 });
  await setSilence(db, testConfig, false, 42, "silent-off-p0", now + 3, { sentAt: now + 3, chatId: 42, messageId: 3 });
  let sends = 0;
  await deliverNotices(db, testConfig, "local-token", now + 4, async () => { sends++; return { state: "SENT", messageId: 901 }; });
  const after = await db.prepare("SELECT effective_amount,override_amount,last_event_key FROM contributions WHERE message_id=10").first();
  const auditAfter = await db.prepare("SELECT COUNT(*) AS n FROM admin_adjustments").first<{ n: number }>();

  expect(await db.prepare("SELECT state,generation FROM campaign_outbound_control WHERE campaign_id=?")
    .bind(testConfig.campaignId).first()).toEqual({ state: "STOPPED", generation: 1 });
  expect(await db.prepare("SELECT silent FROM campaign_controls WHERE campaign_id=?").bind(testConfig.campaignId).first("silent")).toBe(0);
  expect(before).toEqual(after);
  expect(before).toMatchObject({ effective_amount: 0, override_amount: 0 });
  expect(auditAfter).toEqual(auditBefore);
  expect(await db.prepare("SELECT state,publication_hold FROM notices WHERE notice_key='admin:p0-held'").first())
    .toEqual({ state: "PENDING", publication_hold: 1 });
  expect(sends).toBe(0);
});

test("STOP before the atomic outbox claim and admission batch prevents both", async () => {
  const db = await fixture();
  await enqueueNotice(db, testConfig, "admin:claim-race", 42, "Synthetic notice", now);
  let sends = 0;
  await deliverNotices(stopBeforeAdmission(db, "claim-race-stop"), testConfig, "local-token", now + 1,
    async () => { sends++; return { state: "SENT", messageId: 902 }; });
  expect(sends).toBe(0);
  expect(await db.prepare("SELECT state,publication_hold FROM notices WHERE notice_key='admin:claim-race'").first())
    .toEqual({ state: "PENDING", publication_hold: 1 });
  expect(await db.prepare("SELECT COUNT(*) AS n FROM telegram_outbound_attempts").first("n")).toBe(0);
  expect(await db.prepare("SELECT state FROM campaign_outbound_control WHERE campaign_id=?").bind(testConfig.campaignId).first("state"))
    .toBe("STOPPED");
});

test("STOP records an already started Telegram request and does not pretend to cancel it", async () => {
  const db = await fixture();
  await enqueueNotice(db, testConfig, "admin:started", 42, "Synthetic notice", now);
  let requestStarted!: () => void;
  let finishRequest!: (result: { state: "SENT"; messageId: number }) => void;
  const started = new Promise<void>(resolve => { requestStarted = resolve; });
  const response = new Promise<{ state: "SENT"; messageId: number }>(resolve => { finishRequest = resolve; });
  const delivery = deliverNotices(db, testConfig, "local-token", now + 1, async () => {
    requestStarted();
    return response;
  }, "invocation-started-before-stop");
  await started;
  const active = await db.prepare("SELECT attempt_id,state,completed_at,invocation_id FROM telegram_outbound_attempts").first<any>();
  expect(active).toMatchObject({ state: "UNCERTAIN", completed_at: null, invocation_id: "invocation-started-before-stop" });
  await stopOutbound(db, testConfig.campaignId, 42, "started-request-stop", now + 2);
  finishRequest({ state: "SENT", messageId: 903 });
  await delivery;
  expect(await db.prepare("SELECT state,completed_at,telegram_message_id FROM telegram_outbound_attempts WHERE attempt_id=?")
    .bind(active.attempt_id).first()).toMatchObject({ state: "SENT", telegram_message_id: 903 });
  expect(await db.prepare("SELECT state,sent_message_id FROM notices WHERE notice_key='admin:started'").first())
    .toEqual({ state: "SENT", sent_message_id: 903 });
  expect(await db.prepare("SELECT state FROM campaign_outbound_control WHERE campaign_id=?").bind(testConfig.campaignId).first("state"))
    .toBe("STOPPED");
});

test("delayed scheduled invocation observes persistent STOP before doing outbound work", async () => {
  const { db, env } = await deployedFixture();
  await enqueueNotice(db, testConfig, "admin:scheduled", 42, "Synthetic scheduled notice", now);
  await stopOutbound(db, testConfig.campaignId, 42, "scheduled-stop", now + 1);
  const scheduled = worker.scheduled;
  expect(scheduled).toBeDefined();
  await scheduled!({} as ScheduledController, env, {} as ExecutionContext);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM telegram_outbound_attempts").first("n")).toBe(0);
  expect(await db.prepare("SELECT state,publication_hold FROM notices WHERE notice_key='admin:scheduled'").first())
    .toEqual({ state: "PENDING", publication_hold: 1 });
});

test("waitUntil delivery started before STOP cannot admit a later send", async () => {
  const { db, env } = await deployedFixture();
  const paused = pauseNoticeLeaseExpiry(db);
  const waitTasks: Promise<unknown>[] = [];
  const request = new Request("https://local.test/webhook", { method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": env.WEBHOOK_SECRET },
    body: JSON.stringify({ update_id: 77, message: { message_id: 77, date: Math.floor(now / 1000),
      from: { id: 42, is_bot: false }, chat: { id: 42, type: "private" }, text: "/silent on" } }) });
  const response = await worker.fetch!(request, { ...env, DB: paused.db }, { waitUntil: (task: Promise<unknown>) => waitTasks.push(task) } as unknown as ExecutionContext);
  expect(response.status).toBe(200);
  await paused.reached;
  await stopOutbound(db, testConfig.campaignId, 42, "waituntil-stop", now + 1);
  paused.release();
  await Promise.all(waitTasks);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM telegram_outbound_attempts").first("n")).toBe(0);
  expect(await db.prepare("SELECT state,publication_hold FROM notices WHERE notice_key LIKE 'admin:%'").first())
    .toEqual({ state: "PENDING", publication_hold: 1 });
  expect(await db.prepare("SELECT state FROM campaign_outbound_control WHERE campaign_id=?").bind(testConfig.campaignId).first("state"))
    .toBe("STOPPED");
});

test("Telegram timeout stays UNCERTAIN, is not retried, and blocks reopen until reconciled", async () => {
  const db = await fixture();
  await seedIdentity(db);
  await enqueueNotice(db, testConfig, "admin:timeout", 42, "Synthetic notice", now);
  let sends = 0;
  const timeout = async () => { sends++; return { state: "UNCERTAIN" as const, error: "Synthetic timeout after request start" }; };
  await deliverNotices(db, testConfig, "local-token", now + 1, timeout);
  await stopOutbound(db, testConfig.campaignId, 42, "timeout-stop", now + 2);
  await deliverNotices(db, testConfig, "local-token", now + 3, timeout);
  const attempt = await db.prepare("SELECT attempt_id,state,completed_at FROM telegram_outbound_attempts").first<any>();
  expect(sends).toBe(1);
  expect(attempt).toMatchObject({ state: "UNCERTAIN" });
  expect(attempt.completed_at).not.toBeNull();
  expect(await db.prepare("SELECT state FROM notices WHERE notice_key='admin:timeout'").first("state")).toBe("UNCERTAIN");
  expect(await reopenOutbound(db, signerConfig, 42, "reopen-unresolved", await drainEvidence(db, now + 4), now + 4)).toBe(false);
  const attemptRow = await db.prepare(`SELECT operation,invocation_id,outbox_claim_token,gate_generation FROM telegram_outbound_attempts
    WHERE attempt_id=?`).bind(attempt.attempt_id).first<any>();
  const receipt = await makeEvidence<AttemptResolutionEvidence>({ kind: "ATTEMPT_RESOLUTION", version: 1,
    campaignId: testConfig.campaignId, databaseId, botId: 123456, attemptId: attempt.attempt_id,
    operation: attemptRow.operation, invocationId: attemptRow.invocation_id, claimToken: attemptRow.outbox_claim_token,
    generation: attemptRow.gate_generation, state: "FAILED_KNOWN", messageId: null, invocationTerminal: true }, now + 5);
  expect(await resolveOutboundAttempt(db, signerConfig, 42, "timeout-reconcile", receipt, now + 5)).toBe(true);
  expect(await reopenOutbound(db, signerConfig, 42, "reopen-reconciled", await drainEvidence(db, now + 6), now + 6)).toBe(true);
  expect(await db.prepare("SELECT state FROM campaign_outbound_control WHERE campaign_id=?").bind(testConfig.campaignId).first("state"))
    .toBe("OPEN");
  expect(await db.prepare("SELECT state FROM notices WHERE notice_key='admin:timeout'").first("state")).toBe("FAILED_KNOWN");
  expect(await db.prepare("SELECT COUNT(*) AS n FROM campaign_outbound_events WHERE action='ATTEMPT_RECONCILED'")
    .first("n")).toBe(1);
});

test("callback acknowledgements use the same STOP fence", async () => {
  const db = await fixture();
  const network = spyOn(globalThis, "fetch").mockImplementation((async () =>
    Response.json({ ok: true, result: true })) as unknown as typeof fetch);
  try {
    expect(await answerCampaignTelegramCallback(db, testConfig, "local-token", "callback-open", "callback-invocation"))
      .toEqual({ state: "ACKED" });
    expect(network).toHaveBeenCalledTimes(1);
    await stopOutbound(db, testConfig.campaignId, 42, "callback-stop", now + 1);
    expect(await answerCampaignTelegramCallback(db, testConfig, "local-token", "callback-stopped", "callback-after-stop"))
      .toEqual({ state: "BLOCKED" });
    expect(network).toHaveBeenCalledTimes(1);
    expect(await db.prepare("SELECT operation,state FROM telegram_outbound_attempts ORDER BY admitted_at").all())
      .toMatchObject({ results: [{ operation: "CALLBACK_ACK", state: "ACKED" }] });
  } finally { network.mockRestore(); }
});

test("reports persist held snapshots and never send while STOP is active", async () => {
  const db = await fixture();
  await stopOutbound(db, testConfig.campaignId, 42, "report-stop", now);
  let sends = 0;
  const result = await runReports(db, testConfig, "local-token", now + 1, async () => {
    sends++;
    return { state: "SENT", messageId: 904 };
  });
  expect(sends).toBe(0);
  expect(result.created).toBeGreaterThan(0);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM daily_reports WHERE status='PENDING' AND publication_hold=1").first("n"))
    .toBe(result.created);
});

test("unsigned, stale, mismatched and reused reopen receipts cannot open STOP", async () => {
  const db = await fixture();
  await seedIdentity(db);
  await stopOutbound(db, testConfig.campaignId, 42, "receipt-stop-1", now);
  expect(await reopenOutbound(db, signerConfig, 42, "fake-hash", `${"a".repeat(64)}.AA`, now + 1)).toBe(false);
  expect(await reopenOutbound(db, signerConfig, 42, "fake-count", `${"b".repeat(64)} 0`, now + 2)).toBe(false);
  const wrongIdentity = await drainEvidence(db, now + 3, { databaseId: "22222222-2222-2222-2222-222222222222" });
  expect(await reopenOutbound(db, signerConfig, 42, "wrong-d1", wrongIdentity, now + 3)).toBe(false);
  const wrongBot = await drainEvidence(db, now + 4, { botId: 7654321 });
  expect(await reopenOutbound(db, signerConfig, 42, "wrong-bot", wrongBot, now + 4)).toBe(false);
  const token = await drainEvidence(db, now + 5);
  expect(await reopenOutbound(db, signerConfig, 42, "receipt-reopen-1", token, now + 5)).toBe(true);
  await stopOutbound(db, testConfig.campaignId, 42, "receipt-stop-2", now + 6);
  expect(await reopenOutbound(db, signerConfig, 42, "receipt-reuse", token, now + 7)).toBe(false);
  expect(await db.prepare("SELECT state,generation FROM campaign_outbound_control WHERE campaign_id=?")
    .bind(testConfig.campaignId).first()).toEqual({ state: "STOPPED", generation: 3 });
});

test("old STOP event replay after reopen is an idempotent no-op", async () => {
  const db = await fixture();
  await seedIdentity(db);
  await stopOutbound(db, testConfig.campaignId, 42, "duplicate-stop", now);
  expect(await reopenOutbound(db, signerConfig, 42, "duplicate-stop-open", await drainEvidence(db, now + 1), now + 1)).toBe(true);
  const before = await db.prepare("SELECT state,generation,last_transition_id FROM campaign_outbound_control WHERE campaign_id=?")
    .bind(testConfig.campaignId).first();
  const eventsBefore = await db.prepare("SELECT COUNT(*) AS n FROM campaign_outbound_events WHERE action='STOP'").first("n");
  await stopOutbound(db, testConfig.campaignId, 42, "duplicate-stop", now + 2);
  expect(await db.prepare("SELECT state,generation,last_transition_id FROM campaign_outbound_control WHERE campaign_id=?")
    .bind(testConfig.campaignId).first()).toEqual(before);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM campaign_outbound_events WHERE action='STOP'").first("n")).toBe(eventsBefore);
});

test("STOP revokes an admitted request paused immediately before transport start", async () => {
  const db = await fixture();
  await enqueueNotice(db, testConfig, "admin:before-http", 42, "Synthetic notice", now);
  let entered!: () => void;
  let release!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const blockedDb = new Proxy(db, { get(target, property) {
    if (property !== "prepare") {
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    }
    return (sql: string) => {
      const statement = target.prepare(sql);
      if (!sql.includes("UPDATE telegram_outbound_attempts SET transport_state='HTTP_STARTED'")) return statement;
      const wrap = (inner: D1PreparedStatement): D1PreparedStatement => new Proxy(inner, { get(bound, key) {
        if (key === "bind") return (...values: (string | number | null)[]) => wrap(bound.bind(...values));
        if (key === "run") return async () => { entered(); await gate; return bound.run(); };
        const value = Reflect.get(bound, key);
        return typeof value === "function" ? value.bind(bound) : value;
      } });
      return wrap(statement);
    };
  } });
  let sends = 0;
  const delivery = deliverNotices(blockedDb, testConfig, "local-token", now + 1, async () => {
    sends++;
    return { state: "SENT", messageId: 910 };
  });
  await reached;
  expect(await db.prepare("SELECT transport_state,state FROM telegram_outbound_attempts").first())
    .toEqual({ transport_state: "ADMITTED", state: "UNCERTAIN" });
  await stopOutbound(db, testConfig.campaignId, 42, "before-http-stop", now + 2);
  release();
  await delivery;
  expect(sends).toBe(0);
  expect(await db.prepare("SELECT transport_state,state,completed_at FROM telegram_outbound_attempts").first())
    .toMatchObject({ transport_state: "FINISHED", state: "FAILED_KNOWN" });
  expect(await db.prepare("SELECT state,publication_hold,claim_token FROM notices WHERE notice_key='admin:before-http'").first())
    .toEqual({ state: "PENDING", publication_hold: 1, claim_token: null });
  await seedIdentity(db);
  expect(await reopenOutbound(db, signerConfig, 42, "before-http-open", await drainEvidence(db, now + 3), now + 3)).toBe(true);
});

test("manual retry cannot close a live HTTP attempt; the late SENT ID is retained", async () => {
  const db = await fixture();
  await enqueueNotice(db, testConfig, "admin:http-active", 42, "Synthetic notice", now);
  let entered!: () => void;
  let releaseTransport!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const transportGate = new Promise<void>(resolve => { releaseTransport = resolve; });
  let transportStarted = false;
  const delivery = deliverNotices(db, testConfig, "local-token", now + 1, async () => {
    entered();
    await transportGate; // Barrier after D1 transport-start authorization, immediately before the stubbed HTTP.
    transportStarted = true;
    return { state: "SENT", messageId: 911 };
  }, "active-http-invocation");
  await reached;
  const attempt = await db.prepare(`SELECT attempt_id,operation,invocation_id,outbox_claim_token,gate_generation,state,transport_state
    FROM telegram_outbound_attempts`).first<any>();
  expect(attempt).toMatchObject({ state: "UNCERTAIN", transport_state: "HTTP_STARTED" });
  await stopOutbound(db, testConfig.campaignId, 42, "active-http-stop", now + 2);
  const adminMessage = { message_id: 501, date: Math.floor((now + 3) / 1000), chat: { id: 42, type: "private" as const },
    from: { id: 42, is_bot: false }, text: "/notice_retry admin:http-active Verified absent", service: false };
  await handleAdmin(db, testConfig, adminMessage, "manual-during-http", now + 3);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM outbound_manual_decisions WHERE decision_id='manual-during-http'").first("n")).toBe(0);
  expect(transportStarted).toBe(false);
  expect(await reopenOutbound(db, signerConfig, 42, "reopen-during-http", await drainEvidence(db, now + 4), now + 4)).toBe(false);
  const activeReceipt = await makeEvidence<AttemptResolutionEvidence>({ kind: "ATTEMPT_RESOLUTION", version: 1,
    campaignId: testConfig.campaignId, databaseId, botId: 123456, attemptId: attempt.attempt_id,
    operation: attempt.operation, invocationId: attempt.invocation_id, claimToken: attempt.outbox_claim_token,
    generation: attempt.gate_generation, state: "FAILED_KNOWN", messageId: null, invocationTerminal: true }, now + 4);
  expect(await resolveOutboundAttempt(db, signerConfig, 42, "manual-active-reconcile", activeReceipt, now + 4)).toBe(false);
  expect(await db.prepare("SELECT state,transport_state,completed_at FROM telegram_outbound_attempts WHERE attempt_id=?")
    .bind(attempt.attempt_id).first()).toEqual({ state: "UNCERTAIN", transport_state: "HTTP_STARTED", completed_at: null });
  releaseTransport();
  await delivery;
  expect(transportStarted).toBe(true);
  expect(await db.prepare("SELECT state,telegram_message_id FROM telegram_outbound_attempts WHERE attempt_id=?")
    .bind(attempt.attempt_id).first()).toEqual({ state: "SENT", telegram_message_id: 911 });
  expect(await db.prepare("SELECT state,sent_message_id,publication_hold FROM notices WHERE notice_key='admin:http-active'").first())
    .toEqual({ state: "SENT", sent_message_id: 911, publication_hold: 1 });
});

test("late D1 finalization failure stays blocked, then signed invocation and attempt receipts recover its SENT ID", async () => {
  const db = await fixture();
  await seedIdentity(db);
  await enqueueNotice(db, testConfig, "admin:late-finalize", 42, "Synthetic notice", now);
  let batches = 0;
  const broken = new Proxy(db, { get(target, property) {
    if (property === "batch") return async (statements: D1PreparedStatement[]) => {
      batches++;
      if (batches === 2) throw new Error("synthetic D1 finalization outage");
      return target.batch(statements);
    };
    const value = Reflect.get(target, property);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  let sends = 0;
  await deliverNotices(broken, testConfig, "local-token", now + 1, async () => {
    sends++;
    return { state: "SENT", messageId: 912 };
  }, "late-finalize-invocation");
  expect(sends).toBe(1);
  await stopOutbound(db, testConfig.campaignId, 42, "late-finalize-stop", now + 2);
  const attempt = await db.prepare(`SELECT attempt_id,operation,invocation_id,outbox_claim_token,gate_generation,state,transport_state
    FROM telegram_outbound_attempts`).first<any>();
  expect(attempt).toMatchObject({ state: "UNCERTAIN", transport_state: "HTTP_STARTED" });
  let repeated = 0;
  await deliverNotices(db, testConfig, "local-token", now + 3, async () => { repeated++; return { state: "SENT", messageId: 913 }; });
  expect(repeated).toBe(0);
  expect(await reopenOutbound(db, signerConfig, 42, "late-finalize-blocked", await drainEvidence(db, now + 4), now + 4)).toBe(false);
  const invocationReceipt = await makeEvidence<InvocationCompletionEvidence>({ kind: "INVOCATION_COMPLETION", version: 1,
    campaignId: testConfig.campaignId, databaseId, botId: 123456, invocationId: attempt.invocation_id,
    generation: attempt.gate_generation }, now + 5);
  expect(await resolveOutboundInvocation(db, signerConfig, 42, "late-invocation-complete", invocationReceipt, now + 5)).toBe(true);
  const attemptReceipt = await makeEvidence<AttemptResolutionEvidence>({ kind: "ATTEMPT_RESOLUTION", version: 1,
    campaignId: testConfig.campaignId, databaseId, botId: 123456, attemptId: attempt.attempt_id,
    operation: attempt.operation, invocationId: attempt.invocation_id, claimToken: attempt.outbox_claim_token,
    generation: attempt.gate_generation, state: "SENT", messageId: 912, invocationTerminal: true }, now + 6);
  expect(await resolveOutboundAttempt(db, signerConfig, 42, "late-attempt-resolved", attemptReceipt, now + 6)).toBe(true);
  expect(await db.prepare("SELECT state,transport_state,telegram_message_id FROM telegram_outbound_attempts WHERE attempt_id=?")
    .bind(attempt.attempt_id).first()).toEqual({ state: "SENT", transport_state: "RECONCILED", telegram_message_id: 912 });
  expect(await db.prepare("SELECT state,sent_message_id FROM notices WHERE notice_key='admin:late-finalize'").first())
    .toEqual({ state: "SENT", sent_message_id: 912 });
  expect(await reopenOutbound(db, signerConfig, 42, "late-finalize-open", await drainEvidence(db, now + 7), now + 7)).toBe(true);
});

test("a pre-STOP getChat lookup is fenced and STOP-created UI notices stay held", async () => {
  const { db, env } = await deployedFixture();
  await stopOutbound(db, testConfig.campaignId, 42, "lookup-stop", now);
  const network = spyOn(globalThis, "fetch").mockImplementation((async () => {
    throw new Error("network call must be fenced before transport");
  }) as unknown as typeof fetch);
  try {
    const waitTasks: Promise<unknown>[] = [];
    const request = new Request("https://local.test/webhook", { method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": env.WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: 912, message: { message_id: 912, date: Math.floor(now / 1000),
        from: { id: 42, is_bot: false }, chat: { id: 42, type: "private" }, text: "https://t.me/example_group/912" } }) });
    const response = await worker.fetch!(request, env, { waitUntil: (task: Promise<unknown>) => waitTasks.push(task) } as unknown as ExecutionContext);
    await Promise.all(waitTasks);
    expect(response.status).toBe(200);
    expect(network).not.toHaveBeenCalled();
    expect(await db.prepare("SELECT COUNT(*) AS n FROM telegram_outbound_attempts WHERE operation='CHAT_LOOKUP'").first("n")).toBe(0);
    expect(await db.prepare("SELECT state,publication_hold FROM notices WHERE notice_key LIKE 'ui:%'").first())
      .toEqual({ state: "PENDING", publication_hold: 1 });
  } finally { network.mockRestore(); }
});

test("pre-STOP 429 retry_after is held through signed reopen and never auto-sends", async () => {
  const config = { ...testConfig, startDay: "2026-11-21" };
  const db = await fixture(config);
  await seedIdentity(db);
  const reportNow = Date.parse("2026-11-22T10:00:00Z");
  let sends = 0;
  await runReports(db, config, "local-token", reportNow, async () => {
    sends++;
    return { state: "FAILED_KNOWN", error: "Telegram rejected request (429)", retryAfterSeconds: 1 };
  });
  expect(sends).toBe(1);
  expect(await db.prepare("SELECT status,retry_after,publication_hold FROM daily_reports WHERE campaign_id=?")
    .bind(config.campaignId).first()).toMatchObject({ status: "FAILED_KNOWN", publication_hold: 0 });
  await stopOutbound(db, config.campaignId, 42, "late-429-stop", reportNow + 1);
  expect(await db.prepare("SELECT publication_hold FROM daily_reports WHERE campaign_id=?").bind(config.campaignId).first("publication_hold")).toBe(1);
  expect(await reopenOutbound(db, signerConfig, 42, "late-429-reopen", await drainEvidence(db, reportNow + 2), reportNow + 2)).toBe(true);
  await runReports(db, config, "local-token", reportNow + 5_000, async () => {
    sends++;
    return { state: "SENT", messageId: 914 };
  });
  expect(sends).toBe(1);
  expect(await db.prepare("SELECT status,publication_hold FROM daily_reports WHERE campaign_id=?").bind(config.campaignId).first())
    .toEqual({ status: "FAILED_KNOWN", publication_hold: 1 });
});

test("report decision replay for attempt A cannot resolve uncertain attempt B", async () => {
  const config = { ...testConfig, startDay: "2026-11-21" };
  const db = await fixture(config);
  const reportNow = Date.parse("2026-11-22T10:00:00Z");
  const uncertain = async () => ({ state: "UNCERTAIN" as const, error: "synthetic timeout" });
  await runReports(db, config, "local-token", reportNow, uncertain);
  const decision = { day: config.startDay, action: "retry" as const, adminId: 42,
    reason: "Verified absent from Telegram", idempotencyKey: "report-decision-A" };
  // First create A, resolve A, and allow a distinct later B attempt.
  const first = await db.prepare("SELECT attempt_id FROM telegram_outbound_attempts WHERE operation='REPORT' ORDER BY admitted_at LIMIT 1")
    .first<{ attempt_id: string }>();
  expect(await decideReport(db, config, decision, reportNow + 2_000))
    .toEqual({ outcome: "resolved", appliedNow: true });
  expect(await runReports(db, config, "local-token", reportNow + 3_000, uncertain)).toMatchObject({ uncertain: 1 });
  const attempts = await db.prepare("SELECT attempt_id,state FROM telegram_outbound_attempts WHERE operation='REPORT' ORDER BY admitted_at").all<any>();
  const second = attempts.results.at(-1)!;
  expect(second.attempt_id).not.toBe(first?.attempt_id);
  expect(second.state).toBe("UNCERTAIN");
  expect(await decideReport(db, config, decision, reportNow + 4_000))
    .toEqual({ outcome: "resolved", appliedNow: false });
  expect(await db.prepare("SELECT attempt_id,state FROM telegram_outbound_attempts WHERE attempt_id=?").bind(second.attempt_id).first())
    .toEqual({ attempt_id: second.attempt_id, state: "UNCERTAIN" });
  expect(await db.prepare("SELECT status FROM daily_reports WHERE campaign_id=? AND day=?").bind(config.campaignId, config.startDay).first("status"))
    .toBe("UNCERTAIN");
});

test("legacy report command replay cannot bind a later attempt", async () => {
  const config = { ...testConfig, startDay: "2026-11-21" };
  const db = await fixture(config);
  const day = config.startDay;
  const reportNow = Date.parse("2026-11-22T10:00:00Z");
  await db.prepare(`INSERT INTO daily_reports(campaign_id,day,timezone,period_start,period_end,snapshot_at,
      day_total,total,correction,goal,target_chat_id,status,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(config.campaignId, day, config.timezone, 1, 2, 3,
      0, 0, 0, config.goal, config.reportChatId, "UNCERTAIN", 3).run();
  const decision = { day, action: "retry" as const, adminId: 42, reason: "Verified absent from chat", idempotencyKey: "legacy-report-A" };
  expect(await decideReport(db, config, decision, reportNow))
    .toEqual({ outcome: "resolved", appliedNow: true });
  expect(await db.prepare("SELECT attempt_id FROM outbound_manual_decisions WHERE decision_id=?").bind(decision.idempotencyKey).first("attempt_id"))
    .toBeNull();
  await runReports(db, config, "local-token", reportNow + 1_000, async () => ({ state: "UNCERTAIN", error: "attempt B ambiguous" }));
  const attempt = await db.prepare("SELECT attempt_id,state FROM telegram_outbound_attempts WHERE operation='REPORT'").first<any>();
  expect(attempt.state).toBe("UNCERTAIN");
  expect(await decideReport(db, config, decision, reportNow + 2_000))
    .toEqual({ outcome: "resolved", appliedNow: false });
  expect(await db.prepare("SELECT attempt_id,state FROM telegram_outbound_attempts WHERE attempt_id=?").bind(attempt.attempt_id).first())
    .toEqual(attempt);
});

test("notice retry replay for attempt A cannot affect uncertain attempt B", async () => {
  const db = await fixture();
  const intent = "notice:replay-A";
  await enqueueNotice(db, testConfig, intent, -1001, "Synthetic intent", now);
  await deliverNotices(db, testConfig, "local-token", now + 1, async () => ({ state: "UNCERTAIN", error: "attempt A ambiguous" }));
  const command = { message_id: 601, date: Math.floor((now + 2) / 1000), chat: { id: 42, type: "private" as const },
    from: { id: 42, is_bot: false }, text: `/notice_retry ${intent} Verified absent`, service: false };
  await handleAdmin(db, testConfig, command, "notice-decision-A", now + 2);
  await deliverNotices(db, testConfig, "local-token", now + 3, async (_token, chatId) => chatId === -1001
    ? { state: "UNCERTAIN", error: "attempt B ambiguous" } : { state: "SENT", messageId: 915 });
  const second = await db.prepare(`SELECT attempt_id,state FROM telegram_outbound_attempts WHERE business_key=? ORDER BY admitted_at DESC LIMIT 1`)
    .bind(intent).first<any>();
  expect(second.state).toBe("UNCERTAIN");
  await handleAdmin(db, testConfig, command, "notice-decision-A", now + 4);
  expect(await db.prepare("SELECT attempt_id,state FROM telegram_outbound_attempts WHERE attempt_id=?").bind(second.attempt_id).first())
    .toEqual(second);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM outbound_manual_decisions WHERE decision_id='notice-decision-A'").first("n")).toBe(1);
});

test("legacy notice decision replay stays detached from later attempt B", async () => {
  const db = await fixture();
  const intent = "legacy-held-notice";
  await db.prepare(`INSERT INTO notices(notice_key,campaign_id,chat_id,body,created_at,publication_hold)
    VALUES(?,?,?, ?,?,1)`).bind(intent, testConfig.campaignId, -1001, "Legacy synthetic notice", now).run();
  const command = { message_id: 602, date: Math.floor((now + 2) / 1000), chat: { id: 42, type: "private" as const },
    from: { id: 42, is_bot: false }, text: `/notice_retry ${intent} Verified absent`, service: false };
  await handleAdmin(db, testConfig, command, "legacy-notice-A", now + 2);
  expect(await db.prepare("SELECT attempt_id FROM outbound_manual_decisions WHERE decision_id='legacy-notice-A'").first("attempt_id"))
    .toBeNull();
  await deliverNotices(db, testConfig, "local-token", now + 3, async (_token, chatId) => chatId === -1001
    ? { state: "UNCERTAIN", error: "attempt B ambiguous" } : { state: "SENT", messageId: 916 });
  const second = await db.prepare("SELECT attempt_id,state FROM telegram_outbound_attempts WHERE business_key=? ORDER BY admitted_at DESC LIMIT 1")
    .bind(intent).first<any>();
  expect(second.state).toBe("UNCERTAIN");
  await handleAdmin(db, testConfig, command, "legacy-notice-A", now + 4);
  expect(await db.prepare("SELECT attempt_id,state FROM telegram_outbound_attempts WHERE attempt_id=?").bind(second.attempt_id).first())
    .toEqual(second);
});

test("a webhook invocation from the previous generation cannot admit after reopen", async () => {
  const db = await fixture();
  await seedIdentity(db);
  const old = await beginOutboundInvocation(db, testConfig, "WEBHOOK", "old-generation-invocation", now);
  expect(old.generation).toBe(0);
  await stopOutbound(db, testConfig.campaignId, 42, "old-generation-stop", now + 1);
  expect(await finishOutboundInvocation(db, old, now + 2)).toBe(true);
  expect(await reopenOutbound(db, signerConfig, 42, "old-generation-reopen", await drainEvidence(db, now + 3), now + 3)).toBe(true);
  expect(await admitOutboundAttempt(db, testConfig, { operation: "CHAT_LOOKUP", businessKey: "example",
    invocationId: old.invocationId, generation: old.generation })).toBeNull();
});

test("0010 migrates a populated 0009 ledger, holds legacy sends, and is skipped on replay", async () => {
  const db = await createTestDb("0009_notice_source_revision.sql", false);
  await db.prepare("INSERT INTO campaigns(id,timezone,start_day,goal,report_chat_id) VALUES(?,?,?,?,?)")
    .bind("test", testConfig.timezone, testConfig.startDay, testConfig.goal, testConfig.reportChatId).run();
  await db.prepare("INSERT INTO campaigns(id,timezone,start_day,goal,report_chat_id) VALUES(?,?,?,?,?)")
    .bind("other", testConfig.timezone, testConfig.startDay, testConfig.goal, testConfig.reportChatId).run();
  await db.prepare("INSERT INTO chat_aliases(chat_id,campaign_id) VALUES(-1001,'test')").run();
  await db.prepare(`INSERT INTO contributions(source_chat_id,message_id,campaign_id,original_date,local_day,user_id,
      source_amount,source_state,version_date,is_edit,override_amount,last_event_key,updated_at)
    VALUES(-1001,77,'test',100,'2026-11-01',7,108,'VALID',101,1,0,'event-zero',99)`).run();
  await db.prepare(`INSERT INTO event_log(event_key,nonce,update_id,source_chat_id,message_id,campaign_id,original_date,
      local_day,user_id,version_date,is_edit,source_amount,source_state,reason,outcome,old_amount,new_amount,received_at)
    VALUES('event-zero','nonce',77,-1001,77,'test',100,'2026-11-01',7,101,1,108,'VALID',NULL,'APPLIED',108,0,99)`).run();
  await db.prepare(`INSERT INTO admin_adjustments(adjustment_key,nonce,actor_id,source_chat_id,message_id,action,amount,
      old_amount,new_amount,reason,created_at)
    VALUES('override-zero','nonce',42,-1001,77,'OVERRIDE',0,108,0,'Reviewed zero override',100)`).run();
  await db.prepare("INSERT INTO campaign_controls(campaign_id,silent,changed_at,changed_by) VALUES('test',1,100,42)").run();
  await db.prepare(`INSERT INTO notices(notice_key,campaign_id,chat_id,body,state,claim_token,claimed_at,created_at)
    VALUES('notice-pending','test',-1001,'pending','PENDING',NULL,NULL,100),
      ('notice-sending','test',-1001,'in flight','SENDING','legacy-notice-claim',101,101)`).run();
  for (const [day, status, retryAfter, token, lease] of [
    ["2026-11-01", "PENDING", null, null, null],
    ["2026-11-02", "FAILED_KNOWN", 5000, null, null],
    ["2026-11-03", "SENDING", null, "legacy-report-claim", 9000],
  ] as const) {
    await db.prepare(`INSERT INTO daily_reports(campaign_id,day,timezone,period_start,period_end,snapshot_at,day_total,total,
        correction,goal,target_chat_id,status,attempt_token,lease_until,retry_after,updated_at)
      VALUES('test',?,'Europe/Moscow',1,2,3,0,0,0,1000000,-1001,?,?,?,?,100)`)
      .bind(day, status, token, lease, retryAfter).run();
  }
  const beforeContributions = await db.prepare("SELECT source_chat_id,message_id,source_amount,source_state,override_amount,effective_amount,last_event_key FROM contributions").all();
  const beforeEvents = await db.prepare("SELECT event_key,nonce,update_id,new_amount FROM event_log").all();
  const beforeAdjustments = await db.prepare("SELECT adjustment_key,action,amount,old_amount,new_amount,reason FROM admin_adjustments").all();
  await db.exec("CREATE TABLE local_migration_history(name TEXT PRIMARY KEY)");
  const migration = await Bun.file("migrations/0010_outbound_stop_fence.sql").text();
  const applyOnce = async () => {
    const already = await db.prepare("SELECT 1 FROM local_migration_history WHERE name='0010_outbound_stop_fence.sql'").first();
    if (already) return false;
    await db.exec(migration);
    await db.prepare("INSERT INTO local_migration_history(name) VALUES('0010_outbound_stop_fence.sql')").run();
    return true;
  };
  expect(await applyOnce()).toBe(true);
  expect(await applyOnce()).toBe(false);
  expect(await db.prepare("SELECT campaign_id,state,generation FROM campaign_outbound_control ORDER BY campaign_id").all())
    .toMatchObject({ results: [{ campaign_id: "other", state: "STOPPED", generation: 0 }, { campaign_id: "test", state: "STOPPED", generation: 0 }] });
  expect(await db.prepare("SELECT state,publication_hold FROM notices ORDER BY notice_key").all())
    .toMatchObject({ results: [{ state: "PENDING", publication_hold: 1 }, { state: "UNCERTAIN", publication_hold: 1 }] });
  expect(await db.prepare("SELECT day,status,publication_hold,retry_after,attempt_token FROM daily_reports ORDER BY day").all())
    .toMatchObject({ results: [
      { day: "2026-11-01", status: "PENDING", publication_hold: 1 },
      { day: "2026-11-02", status: "FAILED_KNOWN", publication_hold: 1, retry_after: 5000 },
      { day: "2026-11-03", status: "UNCERTAIN", publication_hold: 1, attempt_token: null },
    ] });
  expect(await db.prepare("SELECT silent FROM campaign_controls WHERE campaign_id='test'").first("silent")).toBe(1);
  expect(await db.prepare("SELECT source_chat_id,message_id,source_amount,source_state,override_amount,effective_amount,last_event_key FROM contributions").all())
    .toEqual(beforeContributions);
  expect(await db.prepare("SELECT event_key,nonce,update_id,new_amount FROM event_log").all()).toEqual(beforeEvents);
  expect(await db.prepare("SELECT adjustment_key,action,amount,old_amount,new_amount,reason FROM admin_adjustments").all())
    .toEqual(beforeAdjustments);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM campaign_outbound_events WHERE action='MIGRATION_STOP'").first("n")).toBe(2);
});
