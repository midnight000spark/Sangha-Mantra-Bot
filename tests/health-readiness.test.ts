import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { getConfig, initialize } from "../src/config";
import type { Env } from "../src/types";
import worker from "../src/worker";
import { createTestDb, initializeTestDb, seedIdentity, testConfig } from "./db";

let network: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
beforeEach(() => {
  network = spyOn(globalThis, "fetch").mockImplementation((() => { throw new Error("Unexpected health network call"); }) as unknown as typeof fetch);
});
afterEach(() => {
  try { expect(network).not.toHaveBeenCalled(); }
  finally { network.mockRestore(); }
});

function environment(db: D1Database): Env {
  return {
    DB: db, DEPLOYMENT_ENV: "test", EXPECTED_D1_ID: "11111111-1111-1111-1111-111111111111", EXPECTED_BOT_ID: "123456",
    BOT_TOKEN: "123456:local-token", WEBHOOK_SECRET: "health-local-secret-123456", ADMIN_IDS: "42", CAMPAIGN_ID: "test",
    TIMEZONE: testConfig.timezone, CAMPAIGN_START: testConfig.startDay, REPORT_TIME: testConfig.reportTime,
    GOAL: String(testConfig.goal), MAX_AMOUNT: String(testConfig.maxAmount), ALLOWED_CHAT_IDS: "-1001,-1002", REPORT_CHAT_ID: "-1001",
  };
}

async function fixture() {
  const db = await createTestDb();
  // Synthetic initialization intentionally has no deployment tuple: it starts OPEN.
  await initializeTestDb(db, testConfig);
  await seedIdentity(db);
  return environment(db);
}

/** Include every table, trigger/index definition, generated value and SQLite change counter. */
async function snapshot(db: D1Database) {
  const schema = (await db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all()).results;
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all<{ name: string }>()).results;
  const rows = await Promise.all(tables.map(async ({ name }) => ({ name,
    rows: (await db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()).results.map(row => JSON.stringify(row)).sort(),
  })));
  return { schema, rows, changes: await db.prepare("SELECT total_changes() AS count").first() };
}

/** Record forbidden attempts before throwing, so a swallowed failure cannot pass. */
function readonly(db: D1Database) {
  const calls: string[] = [];
  const violations: string[] = [];
  const deny = (operation: string): never => {
    violations.push(operation);
    throw new Error("Unexpected health database mutation");
  };
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, {
    get(target, property) {
      if (property === "bind") return (...values: unknown[]) => wrap(target.bind(...values));
      if (property === "run") return () => deny("run");
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { calls, violations, db: new Proxy(db, {
    get(target, property) {
      if (property === "prepare") return (sql: string) => {
        calls.push(sql);
        if (!/^\s*SELECT\b/i.test(sql) || sql.includes(";")) return deny(sql);
        return wrap(target.prepare(sql));
      };
      if (property === "batch" || property === "exec") return () => deny(String(property));
      return deny(String(property));
    },
  }) };
}

interface HealthBody {
  status: string;
  ready: boolean;
  readiness: { scope: string; external: string; productionGo: boolean; pendingWorkBlocksReadiness: boolean; blockers: string[] };
  total: { total: string; messages: number; review: number };
  silent: boolean;
  missingIntakeBoundaries: { chat_id: number }[];
  missingConfiguredAliases: number[];
  missingAccess: { chat_id: number }[];
  unresolvedReports: number;
  unresolvedNotices: number;
  recoveryPending: boolean;
  recovery: { restored_at: number; backup_at: number } | null;
  reviews: number;
  lastCronAt: number | null;
  lastEventAt: number | null;
  outbound: { state: string; generation: number | null; openInvocations: number; unresolvedAttempts: number };
  outbox: Record<"notices" | "reports", { pending: number; sending: number; uncertain: number; failed: number; held: number }>;
}

async function probe(env: Env, options: { method?: string; secret?: string } = {}) {
  const before = await snapshot(env.DB);
  const guard = readonly(env.DB);
  let scheduled = 0;
  const ctx = { waitUntil() { scheduled++; throw new Error("Unexpected health background task"); } } as unknown as ExecutionContext;
  try {
    const response = await worker.fetch(new Request("https://health.invalid/health", {
      method: options.method ?? "GET",
      headers: { "X-Telegram-Bot-Api-Secret-Token": options.secret ?? env.WEBHOOK_SECRET },
    }), { ...env, DB: guard.db }, ctx);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    return { response, calls: guard.calls };
  } finally {
    expect(guard.violations).toEqual([]);
    expect(scheduled).toBe(0);
    expect(await snapshot(env.DB)).toEqual(before);
  }
}

async function read(env: Env) {
  const { response } = await probe(env);
  expect(response.status).toBe(200);
  return await response.json() as HealthBody;
}

async function unavailable(env: Env) {
  const { response } = await probe(env);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ status: "unavailable", ready: false,
    readiness: { scope: "local-observed", external: "not_assessed", productionGo: false,
      pendingWorkBlocksReadiness: false, blockers: ["local_state_unavailable"] } });
}

function blocked(body: HealthBody, blocker: string) {
  expect(body.status).toBe("degraded");
  expect(body.ready).toBe(false);
  expect(body.readiness.blockers).toContain(blocker);
}

test("OPEN health preserves legacy fields and is strictly read-only across repeated requests", async () => {
  const env = await fixture();
  expect(getConfig(env).deployment?.sourceChatIds).toBe("-1002,-1001");
  await env.DB.prepare("INSERT INTO system_heartbeat VALUES('test',10,20)").run();
  const body = await read(env);
  expect(body.status).toBe("ok");
  expect(body.ready).toBe(true);
  expect(body.readiness).toEqual({ scope: "local-observed", external: "not_assessed", productionGo: false,
    pendingWorkBlocksReadiness: false, blockers: [] });
  expect(body.total).toEqual({ total: "0", messages: 0, review: 0 });
  expect(body.outbound).toEqual({ state: "OPEN", generation: 0, openInvocations: 0, unresolvedAttempts: 0 });
  expect(body.missingIntakeBoundaries).toEqual([]);
  expect(body.missingConfiguredAliases).toEqual([]);
  expect(body.missingAccess).toEqual([]);
  expect(body.recovery).toBeNull();
  expect(body.recoveryPending).toBe(false);
  expect(body.unresolvedNotices + body.unresolvedReports + body.reviews).toBe(0);
  expect(body.lastCronAt).toBe(10);
  expect(body.lastEventAt).toBe(20);
  expect(await read(env)).toEqual(body);
});

test("auth and method guards precede config validation and every D1 access", async () => {
  const env = { ...await fixture(), TIMEZONE: "invalid-timezone" };
  for (const options of [{ secret: "wrong", method: "GET" }, { secret: "wrong", method: "POST" }, { method: "POST" }, { method: "HEAD" }]) {
    const { response, calls } = await probe(env, options);
    expect(response.status).toBe(options.secret ? 401 : 405);
    expect(calls).toEqual([]);
  }
});

test("STOPPED exposes generation and cannot be ready", async () => {
  const env = await fixture();
  await env.DB.prepare("UPDATE campaign_outbound_control SET state='STOPPED',generation=7 WHERE campaign_id='test'").run();
  const body = await read(env);
  blocked(body, "outbound_stopped");
  expect(body.outbound.state).toBe("STOPPED");
  expect(body.outbound.generation).toBe(7);
});

test("absent outbound control is reported MISSING, never created or assumed OPEN", async () => {
  const db = await createTestDb();
  await seedIdentity(db);
  await db.prepare("INSERT INTO campaigns(id,timezone,start_day,goal,report_chat_id) VALUES('test',?,?,?,-1001)")
    .bind(testConfig.timezone, testConfig.startDay, testConfig.goal).run();
  for (const chat of testConfig.allowedChatIds) {
    await db.prepare("INSERT INTO chat_aliases VALUES(?,'test')").bind(chat).run();
    await db.prepare("INSERT INTO automatic_intake_boundaries VALUES('test',?,1,NULL,'fixture',42,1)").bind(chat).run();
  }
  const body = await read(environment(db));
  blocked(body, "outbound_control_missing");
  expect(body.outbound.state).toBe("MISSING");
  expect(body.outbound.generation).toBeNull();
});

test("missing campaign is unavailable rather than bootstrapped", async () => {
  const db = await createTestDb();
  await seedIdentity(db);
  await unavailable(environment(db));
});

for (const column of ["database_id", "campaign_id", "bot_id", "source_chat_ids", "report_chat_id"] as const) {
  test(`mismatched identity ${column} is sanitized and unavailable`, async () => {
    const env = await fixture();
    const value = column === "bot_id" ? 654321 : column === "report_chat_id" ? -9001 : "wrong-private-value";
    await env.DB.prepare(`UPDATE deployment_identity SET ${column}=?`).bind(value).run();
    await unavailable(env);
  });
}

for (const sql of [
  "DELETE FROM deployment_identity",
  "DROP TABLE deployment_identity",
  "DROP TABLE telegram_outbound_attempts",
  "DROP TABLE automatic_intake_boundaries",
  "ALTER TABLE automatic_intake_boundaries RENAME COLUMN first_message_id TO obsolete_first_message_id",
  "ALTER TABLE automatic_intake_boundaries RENAME COLUMN original_not_before TO obsolete_original_not_before",
  "DROP TABLE campaign_controls",
  "DROP TABLE campaign_silent_watermarks",
  "ALTER TABLE notices RENAME COLUMN source_event_key TO obsolete_source_event_key",
  "ALTER TABLE campaign_outbound_control RENAME COLUMN generation TO obsolete_generation",
  "UPDATE campaigns SET timezone='UTC'",
  "UPDATE campaigns SET start_day='2026-10-01'",
  "UPDATE campaigns SET goal=123",
]) {
  test(`unavailable local state remains unmodified: ${sql}`, async () => {
    const env = await fixture();
    await env.DB.exec(sql);
    await unavailable(env);
  });
}

test("invalid runtime config is sanitized before querying D1", async () => {
  const env = { ...await fixture(), BOT_TOKEN: "654321:private-dummy-token" };
  const { response, calls } = await probe(env);
  expect(response.status).toBe(503);
  expect(calls).toEqual([]);
  const text = await response.text();
  expect(text).not.toContain(env.BOT_TOKEN);
  expect(text).not.toContain("Error");
});

test("a database read failure returns only sanitized unavailability", async () => {
  const env = await fixture();
  const db = new Proxy(env.DB, { get(target, property) {
    if (property === "prepare") return (sql: string) => {
      if (sql.startsWith("SELECT state,generation")) throw new Error("private database diagnostic");
      return target.prepare(sql);
    };
    const value: unknown = Reflect.get(target, property);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  await unavailable({ ...env, DB: db });
});

test("production health requires its own marker and does not accept the TEST marker", async () => {
  const db = await createTestDb();
  const env: Env = { ...environment(db), DEPLOYMENT_ENV: "production", CAMPAIGN_ID: "sangha-production",
    EXPECTED_D1_ID: "10101010-59f2-476d-83f7-1e2e86c19a3e", EXPECTED_BOT_ID: "1010101010",
    BOT_TOKEN: "1010101010:local-token", ALLOWED_CHAT_IDS: "-1001010101010", REPORT_CHAT_ID: "-1001010101010" };
  const config = getConfig(env);
  await initializeTestDb(db, { ...config, deployment: undefined });
  await db.prepare("INSERT INTO deployment_identity VALUES(1,'test',?,?,?,?,?)")
    .bind(env.EXPECTED_D1_ID, env.CAMPAIGN_ID, Number(env.EXPECTED_BOT_ID), env.ALLOWED_CHAT_IDS, Number(env.REPORT_CHAT_ID)).run();
  await unavailable(env);
  await db.prepare("INSERT INTO production_deployment_identity VALUES(1,'production',?,?,?,?,?)")
    .bind(env.EXPECTED_D1_ID, env.CAMPAIGN_ID, Number(env.EXPECTED_BOT_ID), env.ALLOWED_CHAT_IDS, Number(env.REPORT_CHAT_ID)).run();
  expect((await read(env)).ready).toBe(true);
});

test("missing configured aliases and boundaries cannot disappear from readiness", async () => {
  const env = await fixture();
  await env.DB.prepare("DELETE FROM automatic_intake_boundaries WHERE chat_id=-1002").run();
  blocked(await read(env), "missing_intake_boundaries");
  await env.DB.prepare("DELETE FROM chat_aliases WHERE chat_id=-1002").run();
  const body = await read(env);
  blocked(body, "missing_configured_aliases");
  expect(body.missingConfiguredAliases).toEqual([-1002]);
});

test("chat migration preserves mutable report destination and ignores retired membership", async () => {
  const env = await fixture();
  await env.DB.prepare("INSERT INTO chat_aliases VALUES(-2001,'test')").run();
  await env.DB.prepare("UPDATE campaigns SET report_chat_id=-2001").run();
  await env.DB.prepare(`INSERT INTO operational_events(event_key,campaign_id,kind,detail,created_at)
    VALUES('migration','test','CHAT_MIGRATION','{"oldId":-1001,"newId":-2001}',1)`).run();
  await env.DB.prepare("INSERT INTO bot_membership VALUES(-1001,'test','kicked',0,1,1)").run();
  const beforeBoundary = await read(env);
  blocked(beforeBoundary, "missing_intake_boundaries");
  expect(beforeBoundary.missingAccess).toEqual([]);
  await env.DB.prepare("INSERT INTO automatic_intake_boundaries VALUES('test',-2001,1,NULL,'fixture',42,1)").run();
  expect((await read(env)).status).toBe("ok");
});

test("known denied access, recovery, unresolved review and silence are local blockers", async () => {
  const env = await fixture();
  await env.DB.prepare("INSERT INTO bot_membership VALUES(-1001,'test','member',0,1,1)").run();
  await env.DB.prepare("INSERT INTO recovery_state VALUES('test',20,10,NULL,NULL,'private recovery detail')").run();
  await env.DB.prepare(`INSERT INTO contributions(source_chat_id,message_id,campaign_id,original_date,local_day,
    source_amount,source_state,version_date,is_edit,last_event_key,updated_at)
    VALUES(-1001,1,'test',1,'2026-11-01',108,'REVIEW',1,0,'review',1)`).run();
  await env.DB.prepare("INSERT INTO campaign_controls(campaign_id,silent) VALUES('test',1)").run();
  const body = await read(env);
  for (const blocker of ["missing_access", "recovery_pending", "reviews_pending", "silent"]) blocked(body, blocker);
  expect(body.recovery).toEqual({ restored_at: 20, backup_at: 10 });
  expect(body.missingAccess).toHaveLength(1);
  expect(body.reviews).toBe(1);
  expect(body.total.total).toBe("0");
  await env.DB.prepare("UPDATE contributions SET override_amount=0").run();
  expect((await read(env)).reviews).toBe(0);
});

async function queues(db: D1Database, state: string, held = 0) {
  await db.prepare(`INSERT INTO notices(notice_key,campaign_id,chat_id,body,state,created_at,publication_hold)
    VALUES(?,'test',-1001,'private fixture body',?,1,?)`).bind(state, state, held).run();
  await db.prepare(`INSERT INTO daily_reports(campaign_id,day,timezone,period_start,period_end,snapshot_at,
    day_total,total,correction,goal,target_chat_id,status,updated_at,publication_hold)
    VALUES('test',?,'Europe/Moscow',1,2,2,108,108,0,1000000,-1001,?,2,?)`).bind(state, state, held).run();
}

test("ordinary PENDING queues are visible but not a drain or production readiness assertion", async () => {
  const env = await fixture();
  await queues(env.DB, "PENDING");
  const body = await read(env);
  expect(body.ready).toBe(true);
  expect(body.outbox.notices.pending).toBe(1);
  expect(body.outbox.reports.pending).toBe(1);
  expect(body.readiness.external).toBe("not_assessed");
  expect(body.readiness.productionGo).toBe(false);
});

for (const state of ["SENDING", "UNCERTAIN", "FAILED_KNOWN", "PENDING"] as const) {
  test(`blocked outbox ${state} counts both queues without relying on claim tokens`, async () => {
    const env = await fixture();
    await queues(env.DB, state, state === "PENDING" ? 1 : 0);
    const body = await read(env);
    const key = state === "FAILED_KNOWN" ? "failed" : state === "PENDING" ? "held" : state.toLowerCase() as "sending" | "uncertain";
    blocked(body, `outbox_${key}`);
    expect(body.outbox.notices[key]).toBe(1);
    expect(body.outbox.reports[key]).toBe(1);
    expect(body.unresolvedReports).toBe(state === "UNCERTAIN" || state === "FAILED_KNOWN" ? 1 : 0);
    expect(body.unresolvedNotices).toBe(body.unresolvedReports);
  });
}

async function invocation(db: D1Database) {
  await db.prepare(`INSERT INTO telegram_outbound_invocations
    (invocation_id,campaign_id,trigger_kind,generation,state,outcome,started_at)
    VALUES('invocation','test','LOCAL',0,'OPEN','OPEN',1)`).run();
}

test("open invocations block local readiness even before admission", async () => {
  const env = await fixture();
  await invocation(env.DB);
  const body = await read(env);
  blocked(body, "open_invocations");
  expect(body.outbound.openInvocations).toBe(1);
  expect(body.outbound.unresolvedAttempts).toBe(0);
});

for (const completed of [false, true]) {
  test(`UNCERTAIN attempts block readiness with completed_at ${completed ? "set" : "NULL"}`, async () => {
    const env = await fixture();
    await invocation(env.DB);
    await env.DB.prepare(`INSERT INTO telegram_outbound_attempts
      (attempt_id,campaign_id,operation,business_key,invocation_id,gate_generation,state,transport_state,admitted_at,completed_at,result_code)
      VALUES('attempt','test','CALLBACK_ACK','callback','invocation',0,'UNCERTAIN',?,1,?,?)`)
      .bind(completed ? "FINISHED" : "ADMITTED", completed ? 2 : null, completed ? "LOST_RESPONSE" : null).run();
    await env.DB.prepare("UPDATE telegram_outbound_invocations SET state='COMPLETE',outcome='UNCERTAIN',completed_at=3").run();
    const body = await read(env);
    blocked(body, "unresolved_attempts");
    expect(body.outbound.openInvocations).toBe(0);
    expect(body.outbound.unresolvedAttempts).toBe(1);
  });
}

test("SENT history with retained outbox tokens is not active or blocked work", async () => {
  const env = await fixture();
  await queues(env.DB, "SENT", 1);
  await env.DB.prepare("UPDATE notices SET claim_token='historical-notice-token',sent_message_id=99").run();
  await env.DB.prepare("UPDATE daily_reports SET attempt_token='historical-report-token',telegram_message_id=99").run();
  await invocation(env.DB);
  await env.DB.prepare(`INSERT INTO telegram_outbound_attempts
    (attempt_id,campaign_id,operation,business_key,invocation_id,outbox_claim_token,gate_generation,
      state,transport_state,admitted_at,completed_at,result_code,telegram_message_id)
    VALUES('sent-attempt','test','NOTICE','SENT','invocation','historical-notice-token',0,'SENT','FINISHED',1,2,'SENT',99)`).run();
  await env.DB.prepare("UPDATE telegram_outbound_invocations SET state='COMPLETE',outcome='SENT',completed_at=3").run();
  const body = await read(env);
  expect(body.status).toBe("ok");
  expect(body.ready).toBe(true);
  expect(body.outbound.openInvocations + body.outbound.unresolvedAttempts).toBe(0);
  const empty = { pending: 0, sending: 0, uncertain: 0, failed: 0, held: 0 };
  expect(body.outbox).toEqual({ reports: empty, notices: empty });
});

test("deployed initialization still validates identity before writes and starts STOPPED", async () => {
  const env = environment(await createTestDb());
  await seedIdentity(env.DB);
  await initialize(env.DB, getConfig(env));
  const body = await read(env);
  blocked(body, "outbound_stopped");
});
