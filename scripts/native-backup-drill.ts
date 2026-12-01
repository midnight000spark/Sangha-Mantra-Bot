import assert from "node:assert/strict";
import { chmod, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { inspectDatabase, packBackup, readBackup } from "./backup";
import { assertOutboundFixture, canonical, EARLIER_BACKUP, expectedRecovery, OPEN_CAMPAIGN,
  outboundFixture, recoveryFixture } from "./native-backup-fixture";
import { capture, captureSqlite, command, context, digest, equal, file, hash, healthy, initialize, json, logical,
  PROJECT, queries, save, target, type Capture, type Context, type Target } from "./native-backup-local";
import { assertFixture, fixture, totals, type Row, type Snapshot } from "./native-upgrade-fixture";
import { restoreBackup } from "./restore";

async function install(ctx: Context, db: Target, count: number): Promise<void> {
  const previous = count > 6 ? (await queries(ctx, db, "SELECT * FROM d1_migrations ORDER BY id"))[0]! : [];
  for (const migration of ctx.migrations.slice(0, count)) {
    const path = join(db.dir, "migrations", migration.name);
    if (await Bun.file(path).exists()) assert.equal(hash(await readFile(path)), migration.sha256);
    else await writeFile(path, migration.sql, { flag: "wx", mode: 0o600 });
  }
  await command(ctx, db, { kind: "migrate" });
  const ledger = (await queries(ctx, db, "SELECT * FROM d1_migrations ORDER BY id"))[0]!;
  assert.deepEqual(ledger.map(row => row.name), ctx.migrations.slice(0, count).map(item => item.name));
  assert.equal(digest(ledger.slice(0, previous.length)), digest(previous), "Native prior migration ledger changed");
  assert.ok(ledger.every((row, i) => row.id === i + 1 && typeof row.applied_at === "string"));
}

async function source(ctx: Context, version: 6 | 10): Promise<Target> {
  const db = await target(ctx, `source-${String(version).padStart(4, "0")}`);
  await install(ctx, db, 6);
  await file(ctx, db, "shared-fixture", fixture());
  assertFixture((await capture(ctx, db)).data);
  if (version === 10) {
    // Apply each native migration to preexisting campaigns, never simulate a ledger.
    for (const count of [7, 8, 9, 10]) await install(ctx, db, count);
    await file(ctx, db, "outbound-fixture", outboundFixture());
    assertOutboundFixture((await capture(ctx, db)).data);
  }
  await file(ctx, db, "recovery-fixture", recoveryFixture);
  await healthy(ctx, db);
  return db;
}

function summary(state: Capture) {
  return { stateSha256: digest(logical(state)), rawSchemaSha256: digest(state.schema),
    tables: Object.fromEntries(Object.entries(state.data).map(([name, table]) => [name, { count: table.rows.length, sha256: digest(canonical({ [name]: table })) }])),
    ledgerSha256: digest(state.data.d1_migrations), sequenceSha256: digest(state.data.sqlite_sequence), totals: totals(state.data) };
}

function reportOrder(state: Capture): Row[] {
  return state.data.daily_reports!.rows.map(row => ({ campaign_id: row.campaign_id!, day: row.day! }));
}

function preserved(before: Snapshot, after: Snapshot): void {
  const mutable = new Set(["recovery_state", "operational_events", "daily_reports", "notices", "report_audit",
    "campaign_outbound_control", "campaign_outbound_events"]);
  for (const name of Object.keys(before).filter(name => !mutable.has(name))) {
    assert.ok(digest(canonical({ [name]: after[name]! })) === digest(canonical({ [name]: before[name]! })), `Immutable ${name} changed`);
  }
  for (const [name, state] of [["notices", "state"], ["daily_reports", "status"]] as const) {
    const sent = (data: Snapshot) => canonical({ [name]: { columns: data[name]!.columns, rows: data[name]!.rows.filter(row => row[state] === "SENT") } });
    assert.equal(digest(sent(after)), digest(sent(before)), `SENT ${name} changed`);
  }
  const previousAudit = before.report_audit!.rows;
  assert.equal(digest(after.report_audit!.rows.slice(0, previousAudit.length)), digest(previousAudit), "Historical audit order/IDs changed");
}

async function authenticateNegatives(ctx: Context, version: string, archive: string): Promise<void> {
  const envelope: unknown = JSON.parse(await readFile(archive, "utf8"));
  assert.ok(envelope !== null && typeof envelope === "object" && "ciphertext" in envelope && typeof envelope.ciphertext === "string");
  const bytes = Buffer.from(envelope.ciphertext, "base64");
  assert.ok(bytes.length > 16);
  bytes[0] = bytes[0]! ^ 1;
  const tampered = join(ctx.scratch, `tampered-${version}.mantra`);
  await json(tampered, { ...envelope, ciphertext: bytes.toString("base64") });
  const correctKey = process.env.BACKUP_KEY_BASE64;
  const plans = [
    { name: "tamper", archive: tampered, key: correctKey },
    { name: "wrong-key", archive, key: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64") },
  ];
  await json(join(ctx.evidence, `${version}-authentication-plan.json`), {
    cases: plans.map(plan => ({ name: plan.name, expected: "AES-GCM OperationError before output creation" })),
  });
  try {
    for (const plan of plans) {
      const output = join(ctx.scratch, `${version}-${plan.name}.sqlite`);
      const sql = join(ctx.scratch, `${version}-${plan.name}.sql`);
      const outputs = [output, `${output}.restoration.json`, sql];
      for (const path of outputs) assert.equal(await Bun.file(path).exists(), false);
      process.env.BACKUP_KEY_BASE64 = plan.key;
      let rejected = false;
      try {
        await restoreBackup(plan.archive, output, sql);
      } catch (error) {
        // Only authentication rejection counts, never arbitrary rebuild/output failure.
        assert.ok(error instanceof Error && error.name === "OperationError", "Unexpected authentication failure type");
        rejected = true;
      }
      assert.ok(rejected, "Unauthenticated archive unexpectedly restored");
      for (const path of outputs) assert.equal(await Bun.file(path).exists(), false, "Authentication failure created output");
    }
  } finally {
    if (correctKey === undefined) delete process.env.BACKUP_KEY_BASE64;
    else process.env.BACKUP_KEY_BASE64 = correctKey;
  }
}

async function rollback(ctx: Context, version: string, sql: string) {
  const db = await target(ctx, `native_backup_injected_failure_${version}`);
  await file(ctx, db, "sentinel", `CREATE TABLE native_backup_sentinel(id INTEGER PRIMARY KEY AUTOINCREMENT,value TEXT NOT NULL);
    INSERT INTO native_backup_sentinel VALUES(91,'synthetic sentinel');
    CREATE INDEX native_backup_sentinel_value ON native_backup_sentinel(value);`);
  const before = await capture(ctx, db);
  const table = `native_backup_injected_failure_${version}`;
  const expected = `no such table: ${table}`;
  await json(join(ctx.evidence, `${version}-rollback-plan.json`), { expected, target: db.name,
    scope: "Entire final recovered SQL and then missing-table statement in ONE --file call", finalSqlSha256: hash(sql) });
  // Appending after the final trigger also tests the trigger-aware SQL splitter.
  await file(ctx, db, "injected-final-import", `${sql}\nSELECT * FROM ${table};\n`, expected);
  const after = await capture(ctx, db);
  const beforePath = await save(ctx, `${version}-rollback-before`, before);
  const afterPath = await save(ctx, `${version}-rollback-after`, after);
  assert.equal(digest(after), digest(before), "Late failed import changed full schema/rows/ledger/sequence/rowids");
  await healthy(ctx, db);
  return { before: beforePath, after: afterPath,
    baselineSha256: digest(before), result: "PASS" };
}

async function guards(ctx: Context, sql: string, reference: Capture) {
  const db = await target(ctx, "guards-0010");
  await file(ctx, db, "quarantined-import", sql);
  equal(await capture(ctx, db), reference, "Guard copy import");
  const plans = [
    { name: "admission", error: "Outbound STOP or stale invocation", sql: `
      INSERT INTO telegram_outbound_invocations(invocation_id,campaign_id,trigger_kind,generation,state,outcome,started_at)
        SELECT 'post-restore-current','${OPEN_CAMPAIGN}','LOCAL',generation,'OPEN','OPEN',999 FROM campaign_outbound_control WHERE campaign_id='${OPEN_CAMPAIGN}';
      INSERT INTO telegram_outbound_attempts(attempt_id,campaign_id,operation,business_key,invocation_id,gate_generation,state,transport_state,admitted_at)
        SELECT 'post-restore-new','${OPEN_CAMPAIGN}','CALLBACK_ACK','synthetic-guard','post-restore-current',generation,'UNCERTAIN','ADMITTED',999
        FROM campaign_outbound_control WHERE campaign_id='${OPEN_CAMPAIGN}';` },
    { name: "transport", error: "Outbound attempt transition is invalid or unaudited", sql:
      `UPDATE telegram_outbound_attempts SET transport_state='HTTP_STARTED',transport_started_at=999 WHERE attempt_id='NOTICE:${OPEN_CAMPAIGN}';` },
    { name: "invocation", error: "Invocation completion is immutable or unaudited", sql:
      `UPDATE telegram_outbound_invocations SET outcome='SENT' WHERE invocation_id='complete:${OPEN_CAMPAIGN}';` },
    { name: "manual", error: "Manual outbound decisions are append-only", sql: "UPDATE outbound_manual_decisions SET created_at=999;" },
    { name: "events", error: "Outbound control events are append-only", sql: "UPDATE campaign_outbound_events SET created_at=999;" },
    { name: "report-snapshot", error: "Report snapshots are immutable", sql: "UPDATE daily_reports SET total=total+1;" },
  ];
  await json(join(ctx.evidence, "0010-guard-plan.json"), plans.map(({ name, error }) => ({ name, expected: error })));
  const before = await capture(ctx, db);
  for (const plan of plans) {
    await file(ctx, db, `refuse-${plan.name}`, plan.sql, plan.error);
    assert.equal(digest(await capture(ctx, db)), digest(before), `Guard ${plan.name} changed its disposable baseline`);
  }
  // Exercise the same SQL predicates as startOutboundTransport, with zero rows
  // permitted through; separately the trigger above denies an unguarded update.
  const gated = await queries(ctx, db, `UPDATE telegram_outbound_attempts SET transport_state='HTTP_STARTED',transport_started_at=999
    WHERE attempt_id='NOTICE:${OPEN_CAMPAIGN}' AND campaign_id='${OPEN_CAMPAIGN}' AND state='UNCERTAIN' AND transport_state='ADMITTED' AND completed_at IS NULL
    AND EXISTS(SELECT 1 FROM campaign_outbound_control c JOIN telegram_outbound_invocations i
      ON i.invocation_id=telegram_outbound_attempts.invocation_id AND i.campaign_id=c.campaign_id
      WHERE c.campaign_id=telegram_outbound_attempts.campaign_id AND c.state='OPEN'
        AND c.generation=telegram_outbound_attempts.gate_generation AND i.state='OPEN' AND i.generation=telegram_outbound_attempts.gate_generation)
    RETURNING attempt_id;`);
  assert.deepEqual(gated, [[]]);
  const admission = await queries(ctx, db, `INSERT INTO telegram_outbound_attempts
    (attempt_id,campaign_id,operation,business_key,invocation_id,outbox_claim_token,target_chat_id,gate_generation,state,transport_state,admitted_at)
    SELECT 'guarded-new',c.campaign_id,'CALLBACK_ACK','guarded-new',i.invocation_id,NULL,NULL,c.generation,'UNCERTAIN','ADMITTED',999
    FROM campaign_outbound_control c JOIN telegram_outbound_invocations i ON i.invocation_id='active:${OPEN_CAMPAIGN}' AND i.campaign_id=c.campaign_id
    WHERE c.campaign_id='${OPEN_CAMPAIGN}' AND c.state='OPEN' AND c.generation=0 AND i.state='OPEN' AND i.generation=c.generation
      AND NOT EXISTS(SELECT 1 FROM telegram_outbound_attempts a WHERE a.campaign_id=c.campaign_id
        AND a.operation='CALLBACK_ACK' AND a.business_key='guarded-new' AND (a.state='UNCERTAIN' OR a.operation='CALLBACK_ACK'))
    RETURNING attempt_id;`);
  assert.deepEqual(admission, [[]]);
  assert.equal(digest(await capture(ctx, db)), digest(before));
  await healthy(ctx, db);
  return { result: "PASS", expectedRefusals: plans.length, canonicalTransportPredicate: "zero rows",
    canonicalAdmissionPredicate: "zero rows", externalRequests: 0 };
}

async function roundtrip(ctx: Context, version: 6 | 10) {
  const label = String(version).padStart(4, "0");
  const db = await source(ctx, version);
  const before = await capture(ctx, db);
  const sourceEvidence = await save(ctx, `${label}-source`, before);
  const dump = join(db.dir, "native-export.sql");
  // command.startedAt is sampled immediately before the actual command, NOT
  // reconstructed later from pack time. Completion includes process termination.
  const exportCommand = await command(ctx, db, { kind: "export", path: dump });
  await chmod(dump, 0o600);
  const exportedSql = await readFile(dump, "utf8");
  const archive = join(db.dir, "backup.mantra");
  const packed = await packBackup(exportedSql, `synthetic-native-local-${label}`, exportCommand.startedAt, archive);
  await chmod(archive, 0o600);
  const archiveHash = hash(await readFile(archive));
  const manifest = await readBackup(archive);
  assert.equal(manifest.sql, exportedSql);
  assert.equal(manifest.sqlSha256, hash(exportedSql));
  assert.equal(manifest.exportStartedAt, exportCommand.startedAt);
  assert.equal(manifest.exportCompletedAt, packed.exportCompletedAt);
  assert.ok(Date.parse(exportCommand.startedAt) <= Date.parse(exportCommand.completedAt));
  assert.ok(Date.parse(exportCommand.completedAt) <= Date.parse(manifest.exportCompletedAt));

  const rawPath = join(ctx.scratch, `${label}-authenticated-raw.sqlite`);
  const raw = new Database(rawPath, { create: true });
  let rawState: Capture;
  try {
    raw.exec(manifest.sql);
    raw.exec("PRAGMA foreign_keys=ON;");
    assert.deepEqual(inspectDatabase(raw), manifest.summary);
    assert.deepEqual(raw.query("PRAGMA quick_check").all(), [{ quick_check: "ok" }]);
    rawState = captureSqlite(raw);
    await save(ctx, `${label}-authenticated-raw`, rawState);
    equal(rawState, before, "Authenticated native export rebuild");
    // Native export omits implicit rowids. Compare all logical cells and require
    // report order to survive: restore UPDATE trigger IDs depend on that order.
    assert.equal(digest(reportOrder(rawState)), digest(reportOrder(before)), "Native export changed report ordering required by audit projection");
  } finally {
    raw.close();
  }
  await chmod(rawPath, 0o600);
  const rawEvidence = join(ctx.scratch, `${label}-authenticated-raw.json`);
  const restoredPath = join(ctx.scratch, `${label}-restored.sqlite`);
  const sqlPath = join(ctx.scratch, `${label}-quarantined.sql`);
  const receipt = await restoreBackup(archive, restoredPath, sqlPath);
  for (const path of [restoredPath, `${restoredPath}.restoration.json`, sqlPath]) await chmod(path, 0o600);
  assert.equal(receipt.sqlSha256, hash(exportedSql));
  assert.equal(receipt.exportStartedAt, exportCommand.startedAt);
  assert.equal(receipt.exportCompletedAt, manifest.exportCompletedAt);
  assert.equal(receipt.possibleLossWindow.from, new Date(EARLIER_BACKUP).toISOString());
  assert.equal(receipt.possibleLossWindow.to, receipt.restoredAt);
  assert.equal(receipt.outboundPolicy, version === 10 ? "STOPPED" : "LEGACY_RECOVERY_ONLY");
  const restored = new Database(restoredPath, { readonly: true });
  let after: Capture;
  try {
    after = captureSqlite(restored);
    await save(ctx, `${label}-restored`, after);
    assert.deepEqual(inspectDatabase(restored).totals, manifest.summary.totals);
    assert.deepEqual(restored.query("PRAGMA quick_check").all(), [{ quick_check: "ok" }]);
    const expected = expectedRecovery(before.data, reportOrder(rawState), receipt);
    await json(join(ctx.scratch, `${label}-expected-recovery.json`), expected);
    assert.equal(digest(canonical(after.data)), digest(expected), "Independent full recovery projection mismatch; inspect private snapshots");
    assert.equal(digest(logical(after).schema), digest(logical(rawState).schema), "Recovery changed schema");
    assert.equal(digest(after.xinfo), digest(rawState.xinfo), "Recovery changed columns/generated metadata");
    preserved(before.data, after.data);
  } finally {
    restored.close();
  }
  const recoveredSql = await readFile(sqlPath, "utf8");
  assert.ok(recoveredSql.startsWith("-- FINAL QUARANTINED SNAPSHOT"));
  assert.ok(!/^\s*(?:BEGIN(?:\s+IMMEDIATE|\s+TRANSACTION)?|COMMIT)\s*;/m.test(recoveredSql), "Top-level transaction in D1 artifact");
  assert.ok(!/PRAGMA\s+foreign_keys\s*=\s*OFF/i.test(recoveredSql));
  const imported = await target(ctx, `reimport-${label}`);
  await command(ctx, imported, { kind: "file", path: sqlPath });
  const nativeAfter = await capture(ctx, imported);
  const nativeEvidence = await save(ctx, `${label}-native-reimport`, nativeAfter);
  equal(nativeAfter, after, "One-file native reimport");
  // Unlike the original export, final serialization explicitly retains rowids.
  assert.equal(digest(nativeAfter.physical), digest(after.physical), "Final reimport changed physical rowids/audit order");
  await healthy(ctx, imported);
  const rollbackResult = await rollback(ctx, label, recoveredSql);
  const guardResult = version === 10 ? await guards(ctx, recoveredSql, after) : { result: "NOT_APPLICABLE_LEGACY" };
  await authenticateNegatives(ctx, label, archive);
  const sourceAfter = await capture(ctx, db);
  assert.equal(digest(sourceAfter), digest(before), "Source changed during backup/restore");
  assert.equal(hash(await readFile(dump)), manifest.sqlSha256);
  assert.equal(hash(await readFile(archive)), archiveHash);
  return { version: label, result: "PASS", source: summary(before), restored: summary(after), reimported: summary(nativeAfter),
    evidence: { source: sourceEvidence, raw: rawEvidence, restored: join(ctx.scratch, `${label}-restored.json`),
      expectedRecovery: join(ctx.scratch, `${label}-expected-recovery.json`),
      nativeReimport: nativeEvidence, archive, dump, recoveredSql: sqlPath, restorationReceipt: `${restoredPath}.restoration.json` },
    exportTiming: { startedAt: exportCommand.startedAt, commandCompletedAt: exportCommand.completedAt,
      manifestPackagingCompletedAt: manifest.exportCompletedAt, manifestCompletionMeans: "packBackup timestamp, not export command completion" },
    sqlSha256: manifest.sqlSha256, archiveSha256: archiveHash, recoveredSqlSha256: hash(recoveredSql),
    rollback: rollbackResult, guards: guardResult, authenticationNegatives: "PASS", sourceUnchanged: true, archiveUnchanged: true,
    rawImplicitRowids: "captured as private evidence, not promised by native export; report ordering explicitly asserted", nativeLedgerStoresHashes: false };
}

export async function runNativeBackupDrill(): Promise<void> {
  const previousKey = process.env.BACKUP_KEY_BASE64;
  const previousFetch = globalThis.fetch;
  let ctx: Context | undefined;
  let stage = "context";
  try {
    ctx = await context();
    stage = "initialize";
    assert.equal(process.argv.slice(2).length, 0, "Native backup drill accepts no arguments");
    await initialize(ctx);
    process.env.BACKUP_KEY_BASE64 = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
    globalThis.fetch = (() => { throw new Error("Native backup drill forbids external fetch"); }) as unknown as typeof fetch;
    process.stdout.write(`Native synthetic backup evidence: ${ctx.evidence}\nPrivate scratch retained: ${ctx.scratch}\n`);
    const results = [];
    for (const version of [6, 10] as const) {
      stage = `roundtrip-${version}`;
      results.push(await roundtrip(ctx, version));
    }
    stage = "preservation";
    for (const migration of ctx.migrations) assert.equal(hash(await readFile(join(PROJECT, "migrations", migration.name))), migration.sha256);
    const evidence = ctx.evidence;
    const artifacts = await Promise.all((await readdir(evidence)).sort().map(async name => ({ name, sha256: hash(await readFile(join(evidence, name))) })));
    await json(join(ctx.evidence, "receipt.json"), { result: "PASS", scope: "LOCAL_SYNTHETIC_NATIVE_BACKUP", versions: results,
      commands: ctx.commands.length, commandsSha256: hash(await readFile(join(ctx.evidence, "commands.jsonl"))), artifacts,
      privateScratchRetained: true, credentialsInherited: false, remoteCloudflareTested: false, realArchiveTested: false,
      providerPitrTested: false, independentStorageTested: false, productionGo: false,
      networkIsolation: "JS loopback guard plus parent-provided kernel sandbox; no remote commands", completedAt: new Date().toISOString() });
    process.stdout.write(`PASS: local synthetic native 0006/0010 backup proof; receipt: ${ctx.evidence}/receipt.json\n`);
  } catch (error) {
    if (ctx) {
      const diagnostic = join(ctx.scratch, "failure-detail.json");
      const message = error instanceof Error ? error.stack ?? error.message : String(error);
      const key = process.env.BACKUP_KEY_BASE64;
      await json(diagnostic, { stage, detail: key ? message.replaceAll(key, "[REDACTED]") : message });
      await json(join(ctx.evidence, "failure.json"), { result: "FAIL", stage, diagnostic,
        errorType: error instanceof Error ? error.name : "UnknownError", scratch: ctx.scratch, evidence: ctx.evidence,
        commandCount: ctx.commands.length, unexpectedFailureRetried: false });
    }
    // Assertion payloads can contain complete SQL/rows. Keep public failure and
    // receipt sanitized, while private captures/command logs retain diagnostics.
    throw new Error(`Native backup drill STOP at ${stage}; private evidence: ${ctx?.evidence ?? "context allocation failed"}`, { cause: undefined });
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.BACKUP_KEY_BASE64;
    else process.env.BACKUP_KEY_BASE64 = previousKey;
  }
}

if (import.meta.main) await runNativeBackupDrill();
