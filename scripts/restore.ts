import { Database } from "bun:sqlite";
import { inspectDatabase, readBackup } from "./backup";
import { serializeRestore } from "./restore-sql";

const FENCE_TABLES = {
  campaign_outbound_control: "campaign_id,state,generation,last_transition_id,last_receipt_nonce,updated_at,updated_by,reason",
  campaign_outbound_events: "event_id,campaign_id,action,generation,actor_id,receipt_sha256,queue_pending_count,detail,created_at",
  telegram_outbound_invocations: "invocation_id,campaign_id,trigger_kind,event_key,update_id,generation,state,outcome,started_at,completed_at,completed_by,completion_receipt_sha256",
  telegram_outbound_attempts: "attempt_id,campaign_id,operation,business_key,invocation_id,outbox_claim_token,target_chat_id,gate_generation,state,transport_state,admitted_at,transport_started_at,completed_at,telegram_message_id,result_code,receipt_sha256,resolution_event_key,resolved_by,resolved_at,resolution_reason",
  outbound_evidence_uses: "nonce,campaign_id,kind,event_key,stop_event_id,generation,attempt_id,invocation_id,evidence_sha256,payload_sha256,used_at",
  outbound_manual_decisions: "decision_id,campaign_id,operation,business_key,attempt_id,generation,actor_id,outcome,telegram_message_id,created_at",
} as const;

const FENCE_OBJECTS = {
  trigger: [
    "campaign_outbound_control_no_delete", "campaign_outbound_control_reopen_guard",
    "campaign_outbound_events_no_update", "campaign_outbound_events_no_delete",
    "telegram_outbound_invocations_update_guard", "telegram_outbound_invocations_no_delete",
    "telegram_outbound_attempts_admission_guard", "telegram_outbound_attempts_update_guard", "telegram_outbound_attempts_no_delete",
    "outbound_evidence_uses_no_update", "outbound_evidence_uses_no_delete",
    "outbound_manual_decisions_no_update", "outbound_manual_decisions_no_delete",
    "report_resolutions_no_update", "report_resolutions_no_delete",
  ],
  index: [
    "telegram_outbound_invocations_campaign_state", "telegram_outbound_attempts_campaign_state",
    "telegram_outbound_attempts_business", "telegram_outbound_attempts_callback_once",
    "telegram_outbound_attempts_resolution_event", "outbound_evidence_event_once",
  ],
};

function hasFence(database: Database): boolean {
  const schema = database.query("SELECT type,name FROM sqlite_schema").all() as { type: string; name: string }[];
  if (!Object.keys(FENCE_TABLES).some(name => schema.some(row => row.type === "table" && row.name === name))) return false;
  try {
    // Compile every column, even for empty tables: a partial migration is not legacy.
    for (const [table, columns] of Object.entries(FENCE_TABLES)) {
      if (!schema.some(row => row.type === "table" && row.name === table)) throw new Error("Missing fence table");
      database.query(`SELECT ${columns} FROM ${table} WHERE 0`).all();
    }
    for (const table of ["notices", "daily_reports"]) database.query(`SELECT publication_hold FROM ${table} WHERE 0`).all();
    for (const [type, names] of Object.entries(FENCE_OBJECTS)) {
      if (names.some(name => !schema.some(row => row.type === type && row.name === name))) throw new Error("Missing fence guard");
    }
  } catch {
    throw new Error("Incomplete outbound fence schema; refusing unsafe restore");
  }
  return true;
}

function holdClause(database: Database, table: "notices" | "daily_reports"): string {
  const columns = database.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some(column => column.name === "publication_hold") ? ",publication_hold=1" : "";
}

function stopSql(restoredAt: number, restoreId: string, sqlSha256: string): string {
  // Audit first so each changed control points at its own immutable transition.
  // Even an existing STOPPED generation advances: saved admissions must become stale.
  return `
INSERT INTO campaign_outbound_events(event_id,campaign_id,action,generation,actor_id,detail,created_at)
SELECT 'restore:${restoreId}:'||c.id,c.id,CASE WHEN o.campaign_id IS NULL THEN 'INITIAL_STOP' ELSE 'STOP' END,
  CASE WHEN o.campaign_id IS NULL THEN 0 ELSE o.generation+1 END,NULL,
  'Restore from SQL SHA256 ${sqlSha256}; outbound stopped pending reconciliation',${restoredAt}
FROM campaigns c LEFT JOIN campaign_outbound_control o ON o.campaign_id=c.id;
INSERT INTO campaign_outbound_control(campaign_id,state,generation,last_transition_id,last_receipt_nonce,updated_at,updated_by,reason)
SELECT id,'STOPPED',0,'restore:${restoreId}:'||id,NULL,${restoredAt},NULL,
  'Restore from SQL SHA256 ${sqlSha256}; outbound stopped pending reconciliation' FROM campaigns WHERE true
ON CONFLICT(campaign_id) DO UPDATE SET state='STOPPED',generation=campaign_outbound_control.generation+1,
  last_transition_id=excluded.last_transition_id,last_receipt_nonce=NULL,updated_at=excluded.updated_at,
  updated_by=NULL,reason=excluded.reason;
`;
}

export async function restoreBackup(archive: string, output: string, sqlOutput?: string) {
  for (const path of [output, `${output}.restoration.json`, sqlOutput].filter(Boolean) as string[]) {
    if (await Bun.file(path).exists()) throw new Error(`Refusing to overwrite an existing restore output: ${path}`);
  }
  const manifest = await readBackup(archive);
  const database = new Database(output, { create: true });
  // Export start is a conservative lower bound: export may block or take time.
  const backupAt = Date.parse(manifest.exportStartedAt);
  const restoreId = crypto.randomUUID();
  let actual: ReturnType<typeof inspectDatabase>;
  let recoveredSql: string | undefined;
  let fenced: boolean;
  let lossWindowStart: number;
  let restoredAt: number;
  try {
    database.exec(manifest.sql);
    database.exec("PRAGMA foreign_keys=ON;");
    actual = inspectDatabase(database);
    if (JSON.stringify(actual) !== JSON.stringify(manifest.summary)) {
      throw new Error("Restored row counts/totals do not match the authenticated backup manifest");
    }
    fenced = hasFence(database);
    restoredAt = Date.now();
    const recoveryBody = `
${fenced ? stopSql(restoredAt, restoreId, manifest.sqlSha256) : ""}
INSERT INTO recovery_state(campaign_id,restored_at,backup_at,reconciled_at,reconciled_by,reason)
SELECT id,${restoredAt},${backupAt},NULL,NULL,'Restore from SQL SHA256 ${manifest.sqlSha256}' FROM campaigns WHERE true
ON CONFLICT(campaign_id) DO UPDATE SET
  restored_at=excluded.restored_at,
  backup_at=CASE WHEN recovery_state.reconciled_at IS NULL THEN MIN(recovery_state.backup_at,excluded.backup_at) ELSE excluded.backup_at END,
  reconciled_at=NULL,reconciled_by=NULL,reason=excluded.reason;
INSERT INTO operational_events(event_key,campaign_id,kind,detail,created_at)
SELECT 'restore:${restoreId}:'||id,id,'RESTORE','Authenticated backup ${manifest.sqlSha256}; report publication paused',${restoredAt} FROM campaigns;
UPDATE daily_reports SET status='UNCERTAIN',updated_at=${restoredAt},last_error='Restored from backup: check Telegram before any publication'${holdClause(database, "daily_reports")}
WHERE status<>'SENT';
UPDATE notices SET state='UNCERTAIN',last_error='Restored from backup: check Telegram before any publication'${holdClause(database, "notices")}
WHERE state<>'SENT';
`;
    database.exec("BEGIN IMMEDIATE;");
    try {
      database.exec(recoveryBody);
      inspectDatabase(database);
      lossWindowStart = (database.query("SELECT MIN(backup_at) AS at FROM recovery_state WHERE reconciled_at IS NULL")
        .get() as { at: number | null }).at ?? backupAt;
      database.exec("COMMIT;");
    } catch (error) {
      if (database.inTransaction) database.exec("ROLLBACK;");
      throw error;
    }
    // Validate a complete, FK-enforced roundtrip before any success artifact.
    // The private recovery transaction must never be sent to D1 as SQL.
    recoveredSql = serializeRestore(database);
  } finally {
    // Includes dump/schema failures and failed recovery transactions.
    database.close();
  }
  if (sqlOutput) await Bun.write(sqlOutput, recoveredSql!);
  const evidence = {
    restoreId,
    restoredAt: new Date(restoredAt).toISOString(),
    exportStartedAt: manifest.exportStartedAt,
    exportCompletedAt: manifest.exportCompletedAt,
    possibleLossWindow: { from: new Date(lossWindowStart).toISOString(), to: new Date(restoredAt).toISOString() },
    outboundPolicy: fenced ? "STOPPED" : "LEGACY_RECOVERY_ONLY",
    reportsPaused: true,
    reconciliationRequired: true,
    sqlSha256: manifest.sqlSha256,
    verifiedBeforeRecoveryMarker: actual,
    source: manifest.source,
  };
  await Bun.write(`${output}.restoration.json`, `${JSON.stringify(evidence, null, 2)}\n`);
  return evidence;
}

if (import.meta.main) {
  const [archive, output, sqlFlag, sqlOutput] = Bun.argv.slice(2);
  if (!archive || !output || (sqlFlag !== undefined && (sqlFlag !== "--sql" || !sqlOutput)) || Bun.argv.length > 6) {
    throw new Error("Usage: bun scripts/restore.ts <backup.mantra> <new.sqlite> [--sql <new-recovered.sql>]");
  }
  console.log(JSON.stringify(await restoreBackup(archive, output, sqlOutput), null, 2));
}
