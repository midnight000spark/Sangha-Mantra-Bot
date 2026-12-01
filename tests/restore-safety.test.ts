import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { backupKey, inspectDatabase, packBackup, readBackup, type BackupManifest } from "../scripts/backup";
import { fixture } from "../scripts/native-upgrade-fixture";
import { restoreBackup } from "../scripts/restore";
import { serializeRestore } from "../scripts/restore-sql";

type Cell = string | number | null;
type Row = Record<string, Cell>;
type Snapshot = Record<string, Row[]>;
type Receipt = Awaited<ReturnType<typeof restoreBackup>>;

const alpha = "synthetic-alpha";
const beta = "synthetic-beta";
const missing = "synthetic-missing-control";
const error = "Restored from backup: check Telegram before any publication";
const pendingBackupAt = Date.parse("2026-11-01T00:00:00Z");
let directory: string;
let previousKey: string | undefined;
let previousFetch: typeof fetch;
let networkCalls: number;
let databases: Database[];

beforeEach(async () => {
  directory = await mkdtemp("/tmp/opencode/restore-safety-");
  databases = [];
  previousKey = process.env.BACKUP_KEY_BASE64;
  previousFetch = globalThis.fetch;
  networkCalls = 0;
  process.env.BACKUP_KEY_BASE64 = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
  globalThis.fetch = (() => {
    networkCalls++;
    throw new Error("Network forbidden in restore safety tests");
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  try {
    for (const database of databases) database.close();
    expect(networkCalls).toBe(0);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.BACKUP_KEY_BASE64;
    else process.env.BACKUP_KEY_BASE64 = previousKey;
    await rm(directory, { recursive: true, force: true });
  }
});

function open(path = ":memory:"): Database {
  const database = new Database(path);
  databases.push(database);
  return database;
}

function quote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function literal(value: Cell): string {
  return value === null ? "NULL" : typeof value === "number" ? String(value) : `'${value.replaceAll("'", "''")}'`;
}

function schema(database: Database): Row[] {
  return database.query("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name").all() as Row[];
}

function snapshot(database: Database): Snapshot {
  const tables = database.query("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as { name: string }[];
  return Object.fromEntries(tables.map(({ name }) => [name, database.query(`SELECT * FROM ${quote(name)} ORDER BY rowid`).all() as Row[]]));
}

function ordered(snapshot: Snapshot): Snapshot {
  return Object.fromEntries(Object.entries(snapshot).map(([name, rows]) => [name,
    [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  ]));
}

// Synthetic SQL serializer, NOT Wrangler export proof. Tables/data precede all
// triggers so replay preserves historical audit/attempt rows without firing them.
// Every original trigger and index is installed in the resulting database.
function dump(database: Database): string {
  const objects = schema(database);
  const tables = objects.filter(row => row.type === "table" && !String(row.name).startsWith("sqlite_"));
  const inserts = tables.flatMap(table => {
    const name = String(table.name);
    const columns = (database.query(`PRAGMA table_xinfo(${quote(name)})`).all() as { name: string; hidden: number }[])
      .filter(column => column.hidden === 0).map(column => column.name);
    return (database.query(`SELECT ${columns.map(quote).join(",")} FROM ${quote(name)} ORDER BY rowid`).all() as Row[])
      .map(row => `INSERT INTO ${quote(name)}(${columns.map(quote).join(",")}) VALUES(${columns.map(column => literal(row[column]!)).join(",")});`);
  });
  const sequence = objects.some(row => row.name === "sqlite_sequence")
    ? ["DELETE FROM sqlite_sequence;", ...(database.query("SELECT name,seq FROM sqlite_sequence").all() as Row[])
      .map(row => `INSERT INTO sqlite_sequence(name,seq) VALUES(${literal(row.name!)},${literal(row.seq!)});`)] : [];
  return ["PRAGMA foreign_keys=OFF;", ...tables.map(table => `${table.sql};`), ...inserts, ...sequence,
    ...objects.filter(row => row.type !== "table").map(row => `${row.sql};`), "PRAGMA foreign_keys=ON;"].join("\n");
}

async function source(version: 6 | 7 | 10): Promise<Database> {
  const database = open();
  const names = (await readdir(new URL("../migrations/", import.meta.url))).filter(name => name.endsWith(".sql")).sort();
  database.exec("PRAGMA foreign_keys=ON; CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT UNIQUE,applied_at TEXT);");
  for (const [index, name] of names.slice(0, version).entries()) {
    const sql = await Bun.file(new URL(`../migrations/${name}`, import.meta.url)).text();
    if (index === 9) {
      // Install the real schema, seed historical OPEN work, then install ALL
      // unchanged canonical guards. Restore itself never disables any guards.
      const boundary = sql.indexOf("CREATE TRIGGER campaign_outbound_control_no_delete");
      expect(boundary).toBeGreaterThan(0);
      database.exec(sql.slice(0, boundary));
      seedOutbound(database);
      database.exec(sql.slice(boundary));
    } else database.exec(sql);
    database.query("INSERT INTO d1_migrations(name,applied_at) VALUES(?,?)").run(name, "2026-11-10T00:00:00Z");
    if (index === 5) database.exec(fixture());
  }
  database.exec(`
    INSERT INTO recovery_state VALUES('${alpha}',1,${pendingBackupAt},NULL,NULL,'Earlier unresolved restore');
    INSERT INTO recovery_state VALUES('${beta}',2,3,4,42,'Previously reconciled restore');
  `);
  if (version === 10) {
    database.exec(`INSERT INTO campaigns VALUES('${missing}','UTC','2026-11-01',1000000,-1103,NULL);`);
    // 0010 quarantines legacy SENDING itself; add current, post-migration work
    // so restore must also quarantine SENDING and retain its forensic tokens.
    database.exec(`
      UPDATE notices SET state='SENDING',claim_token='saved-notice-claim',claimed_at=123,publication_hold=0
        WHERE notice_key='rejected:${alpha}:2';
      UPDATE daily_reports SET status='SENDING',attempt_token='saved-report-attempt',lease_until=456,retry_after=789,publication_hold=0
        WHERE campaign_id='${alpha}' AND day='2026-11-03';
    `);
  }
  inspectDatabase(database);
  return database;
}

function seedOutbound(database: Database): void {
  database.exec(`
    UPDATE campaign_outbound_control SET state='OPEN',generation=7,last_transition_id='source-open',
      last_receipt_nonce='source-receipt',updated_at=100,updated_by=42,reason='Synthetic approved reopen' WHERE campaign_id='${alpha}';
    UPDATE campaign_outbound_control SET generation=11,last_transition_id='source-stop',
      last_receipt_nonce='older-receipt',updated_at=101,updated_by=42,reason='Synthetic existing stop' WHERE campaign_id='${beta}';
    INSERT INTO campaign_outbound_events VALUES('source-open','${alpha}','REOPEN',7,42,NULL,0,'Synthetic history',100);
    INSERT INTO campaign_outbound_events VALUES('source-stop','${beta}','STOP',11,42,NULL,NULL,'Synthetic history',101);
    INSERT INTO telegram_outbound_invocations VALUES
      ('old-open','${alpha}','WEBHOOK','update:1',1,7,'OPEN','OPEN',90,NULL,NULL,NULL),
      ('old-complete','${alpha}','SCHEDULED','cron:1',NULL,7,'COMPLETE','ACKED',80,89,NULL,NULL);
    INSERT INTO telegram_outbound_attempts(attempt_id,campaign_id,operation,business_key,invocation_id,
      outbox_claim_token,target_chat_id,gate_generation,state,transport_state,admitted_at,transport_started_at,completed_at,telegram_message_id,result_code)
    VALUES
      ('old-admitted','${alpha}','CALLBACK_ACK','callback:1','old-open','saved-callback-token',-1101,7,'UNCERTAIN','ADMITTED',91,NULL,NULL,NULL,NULL),
      ('old-http','${alpha}','CHAT_LOOKUP','chat:1','old-open',NULL,-1101,7,'UNCERTAIN','HTTP_STARTED',91,92,NULL,NULL,NULL),
      ('old-finished','${alpha}','CALLBACK_ACK','callback:2','old-complete',NULL,NULL,7,'ACKED','FINISHED',81,82,83,NULL,'ACKED'),
      ('old-sent','${alpha}','NOTICE','rejected:${alpha}:0','old-complete','historical-sent-claim',-1101,7,'SENT','FINISHED',81,82,83,801,'SENT');
    INSERT INTO outbound_evidence_uses VALUES('source-receipt','${alpha}','DRAIN_REOPEN','reopen:1','source-stop',6,NULL,NULL,
      '${"a".repeat(64)}','${"b".repeat(64)}',99);
    INSERT INTO outbound_manual_decisions VALUES('manual:1','${alpha}','NOTICE','historical:notice',NULL,6,42,'FAILED_KNOWN',NULL,98);
    INSERT INTO report_resolutions VALUES('resolution:1','${alpha}','2026-11-05',97,42,'retry','Synthetic prior reconciliation',NULL,'FAILED_KNOWN');
  `);
}

async function archive(database: Database, name = "source.mantra") {
  // Captured immediately before this synthetic serialization, never invented
  // after export. Native command timing is a separate parent-run drill.
  const startedAt = new Date().toISOString();
  const sql = dump(database);
  const path = join(directory, name);
  await packBackup(sql, "synthetic-bun-sqlite", startedAt, path);
  return { path, sql, startedAt };
}

function expectedRecovery(before: Snapshot, receipt: Receipt, hold: boolean, fenced: boolean): Snapshot {
  const expected = structuredClone(before);
  const at = Date.parse(receipt.restoredAt);
  const backupAt = Date.parse(receipt.exportStartedAt);
  const reason = `Restore from SQL SHA256 ${receipt.sqlSha256}`;
  const fenceReason = `${reason}; outbound stopped pending reconciliation`;
  let auditId = Math.max(0, ...expected.report_audit!.map(row => Number(row.id)));
  for (const report of expected.daily_reports!) {
    if (report.status === "SENT") continue;
    if (report.status !== "UNCERTAIN") expected.report_audit!.push({
      id: ++auditId, campaign_id: report.campaign_id!, day: report.day!, at, from_state: report.status!,
      to_state: "UNCERTAIN", attempt_token: report.attempt_token!, target_chat_id: report.target_chat_id!, error,
    });
    report.status = "UNCERTAIN";
    report.updated_at = at;
    report.last_error = error;
    if (hold) report.publication_hold = 1;
  }
  for (const notice of expected.notices!) {
    if (notice.state === "SENT") continue;
    notice.state = "UNCERTAIN";
    notice.last_error = error;
    if (hold) notice.publication_hold = 1;
  }
  for (const campaign of expected.campaigns!) {
    const id = campaign.id!;
    const eventId = `restore:${receipt.restoreId}:${id}`;
    if (fenced) {
      const control = expected.campaign_outbound_control!.find(row => row.campaign_id === id);
      const generation = control ? Number(control.generation) + 1 : 0;
      expected.campaign_outbound_events!.push({ event_id: eventId, campaign_id: id, action: control ? "STOP" : "INITIAL_STOP",
        generation, actor_id: null, receipt_sha256: null, queue_pending_count: null, detail: fenceReason, created_at: at });
      const stopped = { campaign_id: id, state: "STOPPED", generation, last_transition_id: eventId,
        last_receipt_nonce: null, updated_at: at, updated_by: null, reason: fenceReason };
      if (control) Object.assign(control, stopped);
      else expected.campaign_outbound_control!.push(stopped);
    }
    const marker = expected.recovery_state!.find(row => row.campaign_id === id);
    const recovered = { campaign_id: id, restored_at: at,
      backup_at: marker?.reconciled_at === null ? Math.min(Number(marker.backup_at), backupAt) : backupAt,
      reconciled_at: null, reconciled_by: null, reason };
    if (marker) Object.assign(marker, recovered);
    else expected.recovery_state!.push(recovered);
    expected.operational_events!.push({ event_key: eventId, campaign_id: id, update_id: null, kind: "RESTORE",
      actor_id: null, source_chat_id: null, message_id: null,
      detail: `Authenticated backup ${receipt.sqlSha256}; report publication paused`, created_at: at });
  }
  return expected;
}

function assertStoppedGuards(database: Database): void {
  const before = snapshot(database);
  // Direct INSERT/UPDATE exercises the canonical SQLite gates, with no fetch
  // or mock runtime that could accidentally bypass the actual safety fence.
  database.exec("BEGIN;");
  try {
    database.exec(`INSERT INTO telegram_outbound_invocations(invocation_id,campaign_id,trigger_kind,generation,state,outcome,started_at)
      SELECT 'current-generation','${alpha}','LOCAL',generation,'OPEN','OPEN',200
      FROM campaign_outbound_control WHERE campaign_id='${alpha}';`);
    for (const operation of ["CALLBACK_ACK", "CHAT_LOOKUP"]) {
      expect(() => database.exec(`INSERT INTO telegram_outbound_attempts
        (attempt_id,campaign_id,operation,business_key,invocation_id,gate_generation,state,transport_state,admitted_at)
        SELECT 'new-${operation}','${alpha}','${operation}','new-${operation}','current-generation',generation,'UNCERTAIN','ADMITTED',200
        FROM campaign_outbound_control WHERE campaign_id='${alpha}';`))
        .toThrow("Outbound STOP or stale invocation");
    }
  } finally {
    database.exec("ROLLBACK;");
  }
  expect(() => database.exec("UPDATE telegram_outbound_attempts SET transport_state='HTTP_STARTED',transport_started_at=200 WHERE attempt_id='old-admitted'"))
    .toThrow("Outbound attempt transition is invalid or unaudited");
  expect(() => database.exec("UPDATE telegram_outbound_invocations SET outcome='SENT' WHERE invocation_id='old-complete'"))
    .toThrow("Invocation completion is immutable or unaudited");
  expect(() => database.exec("UPDATE outbound_evidence_uses SET used_at=200"))
    .toThrow("Outbound evidence uses are append-only");
  expect(() => database.exec("UPDATE outbound_manual_decisions SET created_at=200"))
    .toThrow("Manual outbound decisions are append-only");
  expect(snapshot(database)).toEqual(before);
}

async function roundtrip(version: 6 | 7 | 10) {
  const original = await source(version);
  const before = snapshot(original);
  const savedSchema = schema(original);
  const saved = await archive(original);
  const archiveBytes = await Bun.file(saved.path).text();
  const manifest = await readBackup(saved.path);
  expect(manifest.sql).toBe(saved.sql);
  const raw = open();
  raw.exec(manifest.sql);
  expect(snapshot(raw)).toEqual(before);
  expect(schema(raw)).toEqual(savedSchema);
  const path = join(directory, "restored.sqlite");
  const sqlPath = join(directory, "recovered.sql");
  const receipt = await restoreBackup(saved.path, path, sqlPath);
  const restored = open(path);
  const expected = expectedRecovery(before, receipt, version >= 7, version === 10);
  expect(ordered(snapshot(restored))).toEqual(ordered(expected));
  expect(schema(restored)).toEqual(savedSchema);
  expect(receipt.verifiedBeforeRecoveryMarker).toEqual(manifest.summary);
  expect(inspectDatabase(restored).totals).toEqual(manifest.summary.totals);
  expect(manifest.summary.totals).toEqual([{ campaign_id: alpha, total: "5125" }, { campaign_id: beta, total: "7225" }]);
  expect(before.contributions!.filter(row => row.override_amount === 0)).toHaveLength(2);
  expect(receipt.possibleLossWindow.from).toBe(new Date(pendingBackupAt).toISOString());
  expect(receipt.outboundPolicy).toBe(version === 10 ? "STOPPED" : "LEGACY_RECOVERY_ONLY");
  const recoveredSql = await Bun.file(sqlPath).text();
  expect(recoveredSql.startsWith("-- FINAL QUARANTINED SNAPSHOT")).toBe(true);
  expect(recoveredSql).not.toMatch(/^\s*(?:BEGIN(?:\s+IMMEDIATE|\s+TRANSACTION)?|COMMIT)\s*;/m);
  expect(recoveredSql).not.toContain("PRAGMA foreign_keys=OFF");
  const reimported = open();
  reimported.exec("PRAGMA foreign_keys=ON;");
  reimported.transaction(() => reimported.exec(recoveredSql))();
  expect(snapshot(reimported)).toEqual(snapshot(restored));
  expect(schema(reimported)).toEqual(savedSchema);
  expect(inspectDatabase(reimported)).toEqual(inspectDatabase(restored));
  expect(snapshot(original)).toEqual(before);
  expect(await Bun.file(saved.path).text()).toBe(archiveBytes);
  expect(JSON.parse(await Bun.file(`${path}.restoration.json`).text())).toEqual(receipt);
  return { restored, reimported, receipt };
}

test("complete0010 restores OPEN, STOPPED and missing controls to audited STOP; preserves every other historical cell", async () => {
  const { restored, reimported } = await roundtrip(10);
  expect(restored.query("SELECT campaign_id,state,generation,last_receipt_nonce FROM campaign_outbound_control ORDER BY campaign_id").all())
    .toEqual([
      { campaign_id: alpha, state: "STOPPED", generation: 8, last_receipt_nonce: null },
      { campaign_id: beta, state: "STOPPED", generation: 12, last_receipt_nonce: null },
      { campaign_id: missing, state: "STOPPED", generation: 0, last_receipt_nonce: null },
    ]);
  assertStoppedGuards(restored);
  assertStoppedGuards(reimported);
});

for (const version of [6, 7] as const) {
  test(`legacy000${version} recovery preserves SENT snapshots/tokens and does not invent0010 tables`, async () => {
    const { restored } = await roundtrip(version);
    expect(restored.query("SELECT name FROM sqlite_schema WHERE name='campaign_outbound_control'").all()).toEqual([]);
    expect(restored.query("SELECT DISTINCT state FROM notices WHERE state<>'SENT'").all()).toEqual([{ state: "UNCERTAIN" }]);
    expect(restored.query("SELECT DISTINCT status FROM daily_reports WHERE status<>'SENT'").all()).toEqual([{ status: "UNCERTAIN" }]);
  });
}

test("a second restore advances all controls again, uses fresh transitions, and keeps the oldest pending loss window", async () => {
  const first = await roundtrip(10);
  const before = snapshot(first.restored);
  const saved = await archive(first.restored, "second.mantra");
  const receipt = await restoreBackup(saved.path, join(directory, "second.sqlite"));
  const second = open(join(directory, "second.sqlite"));
  expect(receipt.restoreId).not.toBe(first.receipt.restoreId);
  expect(receipt.possibleLossWindow.from).toBe(first.receipt.possibleLossWindow.from);
  expect(ordered(snapshot(second))).toEqual(ordered(expectedRecovery(before, receipt, true, true)));
  assertStoppedGuards(second);
});

for (const mutation of [
  "DROP TABLE outbound_manual_decisions;",
  "ALTER TABLE telegram_outbound_invocations RENAME COLUMN outcome TO missing_outcome;",
  "DROP TRIGGER telegram_outbound_attempts_admission_guard;",
  "DROP INDEX outbound_evidence_event_once;",
]) {
  test(`partial0010 is rejected without a receipt or recovered SQL: ${mutation}`, async () => {
    const original = await source(10);
    original.exec(mutation);
    const before = snapshot(original);
    const saved = await archive(original);
    const path = join(directory, "partial.sqlite");
    const sqlPath = join(directory, "partial.sql");
    await expect(restoreBackup(saved.path, path, sqlPath)).rejects.toThrow("Incomplete outbound fence schema");
    expect(await Bun.file(`${path}.restoration.json`).exists()).toBe(false);
    expect(await Bun.file(sqlPath).exists()).toBe(false);
    const failed = open(path);
    expect(snapshot(failed)).toEqual(before);
    failed.exec("BEGIN EXCLUSIVE; ROLLBACK;");
  });
}

test("even one orphan0010 table is not misclassified as legacy", async () => {
  const original = await source(6);
  original.exec("CREATE TABLE campaign_outbound_events(event_id TEXT PRIMARY KEY);");
  const saved = await archive(original);
  const path = join(directory, "orphan.sqlite");
  await expect(restoreBackup(saved.path, path)).rejects.toThrow("Incomplete outbound fence schema");
  expect(await Bun.file(`${path}.restoration.json`).exists()).toBe(false);
  expect(snapshot(open(path))).toEqual(snapshot(original));
});

test("a late recovery failure rolls back controls, markers, events and report audit together and emits no success", async () => {
  const original = await source(10);
  original.exec(`CREATE TRIGGER synthetic_restore_failure BEFORE UPDATE ON notices
    BEGIN SELECT RAISE(ABORT,'Synthetic late recovery failure'); END;`);
  const before = snapshot(original);
  const saved = await archive(original);
  const path = join(directory, "failed.sqlite");
  const sqlPath = join(directory, "failed.sql");
  await expect(restoreBackup(saved.path, path, sqlPath)).rejects.toThrow("Synthetic late recovery failure");
  expect(await Bun.file(`${path}.restoration.json`).exists()).toBe(false);
  expect(await Bun.file(sqlPath).exists()).toBe(false);
  const failed = open(path);
  expect(snapshot(failed)).toEqual(before);
  expect(schema(failed)).toEqual(schema(original));
  failed.exec("BEGIN EXCLUSIVE; ROLLBACK;");
});

test("a late failure in one whole-artifact SQLite transaction leaves the destination sentinel and schema unchanged", async () => {
  await roundtrip(10);
  const sql = await Bun.file(join(directory, "recovered.sql")).text();
  const database = open();
  database.exec("PRAGMA foreign_keys=ON; CREATE TABLE destination_sentinel(value TEXT); INSERT INTO destination_sentinel VALUES('unchanged');");
  const before = snapshot(database);
  const beforeSchema = schema(database);
  expect(() => database.transaction(() => database.exec(`${sql}\nINSERT INTO synthetic_late_import_failure VALUES(1);`))())
    .toThrow("synthetic_late_import_failure");
  expect(database.inTransaction).toBe(false);
  expect(snapshot(database)).toEqual(before);
  expect(schema(database)).toEqual(beforeSchema);
});

test("final SQL preserves quoted identifiers, NUL text, blobs, large integers, generated columns, views and sequence gaps", () => {
  const original = open();
  original.exec(`CREATE TABLE "odd""name"(id INTEGER PRIMARY KEY AUTOINCREMENT, "text'column" TEXT, payload BLOB,
    large INTEGER, computed TEXT GENERATED ALWAYS AS ("text'column" || '!') STORED);
    INSERT INTO "odd""name"(id,"text'column",payload,large) VALUES(7,CAST(X'61006227' AS TEXT),X'00FF27',9223372036854775807);
    INSERT INTO "odd""name"(id) VALUES(100); DELETE FROM "odd""name" WHERE id=100;
    CREATE VIEW "saved view" AS SELECT id,computed FROM "odd""name";
    CREATE INDEX "saved index" ON "odd""name"(large);
    CREATE TRIGGER "saved trigger" BEFORE DELETE ON "odd""name" BEGIN SELECT RAISE(ABORT,'preserved'); END;`);
  const sql = serializeRestore(original);
  expect(sql).toContain("9223372036854775807");
  expect(sql).toContain("X'00FF27'");
  const restored = open();
  restored.transaction(() => restored.exec(sql))();
  expect(schema(restored)).toEqual(schema(original));
  expect(restored.query(`SELECT hex("text'column") text,hex(payload) payload,CAST(large AS TEXT) large,hex(computed) computed FROM "odd""name"`).get())
    .toEqual(original.query(`SELECT hex("text'column") text,hex(payload) payload,CAST(large AS TEXT) large,hex(computed) computed FROM "odd""name"`).get());
  expect(restored.query("SELECT * FROM sqlite_sequence").all()).toEqual(original.query("SELECT * FROM sqlite_sequence").all());
  expect(restored.query("SELECT seq FROM sqlite_sequence").get()).toEqual({ seq: 100 });
  expect(() => restored.exec(`DELETE FROM "odd""name"`)).toThrow("preserved");
});

test("cyclic foreign keys are deferred only inside the whole import transaction and checked at commit", () => {
  const original = open();
  original.exec(`PRAGMA foreign_keys=ON; BEGIN; PRAGMA defer_foreign_keys=ON;
    CREATE TABLE a(id INTEGER PRIMARY KEY,b INTEGER REFERENCES b(id));
    CREATE TABLE b(id INTEGER PRIMARY KEY,a INTEGER REFERENCES a(id));
    INSERT INTO a VALUES(1,1); INSERT INTO b VALUES(1,1); COMMIT;`);
  const sql = serializeRestore(original);
  expect(sql).toContain("PRAGMA defer_foreign_keys=ON;");
  const restored = open();
  restored.exec("PRAGMA foreign_keys=ON;");
  restored.transaction(() => restored.exec(sql))();
  expect(snapshot(restored)).toEqual(snapshot(original));
  expect(restored.query("PRAGMA foreign_key_check").all()).toEqual([]);
  const failed = open();
  failed.exec("PRAGMA foreign_keys=ON;");
  const invalid = sql.replace('VALUES(1,1,1);', 'VALUES(1,1,999);');
  expect(invalid).not.toBe(sql);
  expect(() => failed.transaction(() => failed.exec(invalid))()).toThrow();
  expect(schema(failed)).toEqual([]);
});

test("unsupported SQLite internal tables fail explicitly instead of silently disappearing", () => {
  const original = open();
  original.exec("CREATE TABLE samples(id INTEGER PRIMARY KEY); INSERT INTO samples VALUES(1); ANALYZE;");
  expect(() => serializeRestore(original)).toThrow("Unsupported schema object");
});

test("WITHOUT ROWID and real storage values survive the final snapshot", () => {
  const original = open();
  original.exec(`CREATE TABLE precise(key TEXT PRIMARY KEY,value REAL) WITHOUT ROWID;
    INSERT INTO precise VALUES('fraction',0.1),('tiny',1.2345678901234567e-200),('whole',1.0);`);
  const restored = open();
  restored.transaction(() => restored.exec(serializeRestore(original)))();
  const query = "SELECT key,typeof(value) storage,value FROM precise ORDER BY key";
  expect(restored.query(query).all()).toEqual(original.query(query).all());
  expect(schema(restored)).toEqual(schema(original));
});

test("tampering and wrong ephemeral keys fail authentication before creating restore outputs", async () => {
  const original = await source(6);
  const saved = await archive(original);
  const envelope = await Bun.file(saved.path).json() as { format: string; iv: string; ciphertext: string };
  const bytes = Buffer.from(envelope.ciphertext, "base64");
  bytes[0] = bytes[0]! ^ 1;
  const tampered = join(directory, "tampered.mantra");
  await Bun.write(tampered, JSON.stringify({ ...envelope, ciphertext: bytes.toString("base64") }));
  for (const [index, path] of [tampered, saved.path].entries()) {
    if (index === 1) process.env.BACKUP_KEY_BASE64 = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
    const output = join(directory, `unauthenticated-${index}.sqlite`);
    const sql = `${output}.sql`;
    await expect(restoreBackup(path, output, sql)).rejects.toThrow();
    for (const file of [output, sql, `${output}.restoration.json`]) expect(await Bun.file(file).exists()).toBe(false);
  }
});

async function writeManifest(manifest: BackupManifest, path: string): Promise<void> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv,
    additionalData: new TextEncoder().encode(manifest.format) }, await backupKey(),
  Bun.gzipSync(new TextEncoder().encode(JSON.stringify(manifest))));
  await Bun.write(path, JSON.stringify({ format: manifest.format, iv: Buffer.from(iv).toString("base64"),
    ciphertext: Buffer.from(ciphertext).toString("base64") }));
}

test("authenticated manifest counts and totals are still verified before recovery", async () => {
  const original = await source(6);
  const saved = await archive(original);
  const manifest = await readBackup(saved.path);
  manifest.summary.totals[0]!.total = "0";
  const bad = join(directory, "bad-summary.mantra");
  await writeManifest(manifest, bad);
  const path = join(directory, "bad-summary.sqlite");
  await expect(restoreBackup(bad, path)).rejects.toThrow("Restored row counts/totals do not match");
  expect(snapshot(open(path))).toEqual(snapshot(original));
  expect(await Bun.file(`${path}.restoration.json`).exists()).toBe(false);
});

for (const existing of ["database", "receipt", "sql"] as const) {
  test(`refuses to overwrite existing ${existing} and preserves every preexisting byte`, async () => {
    const original = await source(6);
    const saved = await archive(original);
    const path = join(directory, "protected.sqlite");
    const sql = join(directory, "protected.sql");
    const receipt = `${path}.restoration.json`;
    const protectedPath = existing === "database" ? path : existing === "receipt" ? receipt : sql;
    await Bun.write(protectedPath, "Synthetic existing evidence: do not overwrite");
    await expect(restoreBackup(saved.path, path, sql)).rejects.toThrow("Refusing to overwrite");
    expect(await Bun.file(protectedPath).text()).toBe("Synthetic existing evidence: do not overwrite");
    for (const file of [path, sql, receipt].filter(file => file !== protectedPath)) {
      expect(await Bun.file(file).exists()).toBe(false);
    }
  });
}
