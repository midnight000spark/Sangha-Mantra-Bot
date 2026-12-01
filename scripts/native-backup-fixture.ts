import assert from "node:assert/strict";
import type { Row, Snapshot } from "./native-upgrade-fixture";

export const OPEN_CAMPAIGN = "synthetic-local-open";
export const STOPPED_CAMPAIGN = "synthetic-local-stopped";
export const MISSING_CAMPAIGN = "synthetic-missing-control";
export const EARLIER_BACKUP = Date.parse("2026-11-01T00:00:00Z");
const RESTORE_ERROR = "Restored from backup: check Telegram before any publication";

export const recoveryFixture = `
INSERT INTO recovery_state VALUES('synthetic-alpha',1,${EARLIER_BACKUP},NULL,NULL,'Synthetic unresolved recovery');
INSERT INTO recovery_state VALUES('synthetic-beta',2,3,4,42,'Synthetic previously reconciled recovery');
`;

// All canonical guards remain installed. These are new local-only campaigns,
// not an illicit STOPPED -> OPEN transition or fabricated signed drain evidence.
// Initial SQL rows model canonical local initialization/admission; no HTTP runs.
export function outboundFixture(): string {
  const campaigns = [OPEN_CAMPAIGN, STOPPED_CAMPAIGN];
  const statements = campaigns.flatMap((id, index) => {
    const chat = -1201 - index;
    return [
      `INSERT INTO campaigns VALUES('${id}','UTC','2026-11-01',1000000,${chat},NULL);`,
      `INSERT INTO chat_aliases VALUES(${chat},'${id}');`,
      `INSERT INTO campaign_outbound_events(event_id,campaign_id,action,generation,detail,created_at)
       VALUES('initial:${id}','${id}','INITIAL_OPEN',0,'Synthetic local initialization; no external authorization',100);`,
      `INSERT INTO campaign_outbound_control VALUES('${id}','OPEN',0,'initial:${id}',NULL,100,NULL,'Synthetic local initialization');`,
      `INSERT INTO campaign_controls VALUES('${id}',1,101,42,'2026-11-01',102);`,
      `INSERT INTO automatic_intake_boundaries VALUES('${id}',${chat},10,NULL,'Synthetic local boundary',42,103);`,
      `INSERT INTO campaign_silent_watermarks VALUES('${id}',42,42,1000,1,1,'synthetic:${id}');`,
      `INSERT INTO notices(notice_key,campaign_id,chat_id,body,state,claim_token,claimed_at,created_at)
       VALUES('notice:${id}','${id}',${chat},'Synthetic unsent notice','SENDING','claim:${id}',104,103);`,
      `INSERT INTO daily_reports(campaign_id,day,timezone,period_start,period_end,snapshot_at,day_total,total,correction,goal,
          target_chat_id,body,status,attempt_token,lease_until,attempt_count,retry_after,updated_at)
       VALUES('${id}','2026-11-01','UTC',1,2,103,0,0,0,1000000,${chat},'Synthetic unsent report','SENDING','report:${id}',999,1,998,104);`,
      `INSERT INTO telegram_outbound_invocations(invocation_id,campaign_id,trigger_kind,event_key,generation,state,outcome,started_at)
       SELECT 'active:${id}',campaign_id,'LOCAL','synthetic:${id}',generation,'OPEN','OPEN',104
       FROM campaign_outbound_control WHERE campaign_id='${id}' AND state='OPEN';`,
      // Same OPEN/generation/invocation/duplicate predicates as canonical admission.
      ...["NOTICE", "CHAT_LOOKUP"].map(operation => `INSERT INTO telegram_outbound_attempts
        (attempt_id,campaign_id,operation,business_key,invocation_id,outbox_claim_token,target_chat_id,gate_generation,state,transport_state,admitted_at)
        SELECT '${operation}:${id}',c.campaign_id,'${operation}',${operation === "NOTICE" ? `'notice:${id}'` : `'lookup:${id}'`},
          i.invocation_id,${operation === "NOTICE" ? `'claim:${id}'` : "NULL"},${chat},c.generation,'UNCERTAIN','ADMITTED',105
        FROM campaign_outbound_control c JOIN telegram_outbound_invocations i ON i.campaign_id=c.campaign_id
        WHERE c.campaign_id='${id}' AND c.state='OPEN' AND c.generation=0
          AND i.invocation_id='active:${id}' AND i.state='OPEN' AND i.generation=c.generation
          AND NOT EXISTS(SELECT 1 FROM telegram_outbound_attempts a WHERE a.campaign_id=c.campaign_id
            AND a.operation='${operation}' AND a.business_key=${operation === "NOTICE" ? `'notice:${id}'` : `'lookup:${id}'`}
            AND (a.state='UNCERTAIN' OR a.operation='CALLBACK_ACK'));`),
      `UPDATE telegram_outbound_attempts SET transport_state='HTTP_STARTED',transport_started_at=106
       WHERE attempt_id='CHAT_LOOKUP:${id}';`,
      // HTTP_STARTED is deliberately still UNCERTAIN: no fabricated Telegram result.
      `INSERT INTO telegram_outbound_invocations(invocation_id,campaign_id,trigger_kind,generation,state,outcome,started_at,completed_at)
       VALUES('complete:${id}','${id}','LOCAL',0,'COMPLETE','NO_ADMISSION',90,91);`,
      `INSERT INTO outbound_manual_decisions VALUES('manual:${id}','${id}','NOTICE','synthetic-historical-non-send',NULL,0,42,'FAILED_KNOWN',NULL,92);`,
    ];
  });
  statements.push(`
INSERT INTO campaign_outbound_events(event_id,campaign_id,action,generation,actor_id,detail,created_at)
 VALUES('stop:${STOPPED_CAMPAIGN}','${STOPPED_CAMPAIGN}','STOP',1,42,'Synthetic stop after admission',110);
UPDATE campaign_outbound_control SET state='STOPPED',generation=generation+1,last_transition_id='stop:${STOPPED_CAMPAIGN}',
 updated_at=110,updated_by=42,reason='Synthetic stop after admission' WHERE campaign_id='${STOPPED_CAMPAIGN}';
INSERT INTO campaigns VALUES('${MISSING_CAMPAIGN}','UTC','2026-11-01',1000000,-1203,NULL);
INSERT INTO daily_reports(campaign_id,day,timezone,period_start,period_end,snapshot_at,day_total,total,correction,goal,
 target_chat_id,body,status,updated_at)
 VALUES('${OPEN_CAMPAIGN}','2026-11-02','UTC',2,3,110,0,0,0,1000000,-1201,'Synthetic never-sent retry','FAILED_KNOWN',110);
INSERT INTO report_resolutions VALUES('synthetic-retry','${OPEN_CAMPAIGN}','2026-11-02',120,42,'retry','Synthetic manual retry; no HTTP',NULL,'FAILED_KNOWN');
`);
  return statements.join("\n");
}

export interface RecoveryReceipt {
  restoreId: string;
  restoredAt: string;
  exportStartedAt: string;
  sqlSha256: string;
}

// Row ordering is not a logical table contract. Retain ALL cells (including audit
// IDs), while separately asserting daily_reports physical order for trigger IDs.
export function canonical(data: Snapshot): Snapshot {
  return Object.fromEntries(Object.keys(data).sort().map(name => {
    const table = data[name]!;
    const rows = table.rows.map(row => Object.fromEntries(table.columns.map(column => {
      assert.ok(Object.hasOwn(row, column), `Missing cell in ${name}`);
      return [column, row[column]!];
    })));
    rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    return [name, { columns: table.columns, rows }];
  }));
}

/** Independent JS projection: never executes recovery SQL or reads restored rows. */
export function expectedRecovery(source: Snapshot, reportOrder: Row[], receipt: RecoveryReceipt): Snapshot {
  const result = structuredClone(source);
  const at = Date.parse(receipt.restoredAt);
  const backupAt = Date.parse(receipt.exportStartedAt);
  assert.ok(Number.isFinite(at) && Number.isFinite(backupAt));
  const reason = `Restore from SQL SHA256 ${receipt.sqlSha256}`;
  const fenceReason = `${reason}; outbound stopped pending reconciliation`;
  const audit = result.report_audit!.rows;
  let auditId = Math.max(0, ...audit.map(row => Number(row.id)));
  for (const orderedReport of reportOrder) {
    const report = result.daily_reports!.rows.find(row => row.campaign_id === orderedReport.campaign_id && row.day === orderedReport.day)!;
    if (report.status === "SENT") continue;
    if (report.status !== "UNCERTAIN") audit.push({ id: ++auditId, campaign_id: report.campaign_id!, day: report.day!, at,
      from_state: report.status!, to_state: "UNCERTAIN", attempt_token: report.attempt_token!,
      target_chat_id: report.target_chat_id!, error: RESTORE_ERROR });
    report.status = "UNCERTAIN";
    report.updated_at = at;
    report.last_error = RESTORE_ERROR;
    if (result.daily_reports!.columns.includes("publication_hold")) report.publication_hold = 1;
  }
  for (const notice of result.notices!.rows) {
    if (notice.state === "SENT") continue;
    notice.state = "UNCERTAIN";
    notice.last_error = RESTORE_ERROR;
    if (result.notices!.columns.includes("publication_hold")) notice.publication_hold = 1;
  }
  for (const campaign of result.campaigns!.rows) {
    const id = campaign.id!;
    const eventId = `restore:${receipt.restoreId}:${id}`;
    if (result.campaign_outbound_control) {
      const control = result.campaign_outbound_control.rows.find(row => row.campaign_id === id);
      const generation = control ? Number(control.generation) + 1 : 0;
      result.campaign_outbound_events!.rows.push({ event_id: eventId, campaign_id: id, action: control ? "STOP" : "INITIAL_STOP",
        generation, actor_id: null, receipt_sha256: null, queue_pending_count: null, detail: fenceReason, created_at: at });
      const stopped = { campaign_id: id, state: "STOPPED", generation, last_transition_id: eventId,
        last_receipt_nonce: null, updated_at: at, updated_by: null, reason: fenceReason };
      if (control) Object.assign(control, stopped);
      else result.campaign_outbound_control.rows.push(stopped);
    }
    const marker = result.recovery_state!.rows.find(row => row.campaign_id === id);
    const recovered = { campaign_id: id, restored_at: at,
      backup_at: marker?.reconciled_at === null ? Math.min(Number(marker.backup_at), backupAt) : backupAt,
      reconciled_at: null, reconciled_by: null, reason };
    if (marker) Object.assign(marker, recovered);
    else result.recovery_state!.rows.push(recovered);
    result.operational_events!.rows.push({ event_key: eventId, campaign_id: id, update_id: null, kind: "RESTORE", actor_id: null,
      source_chat_id: null, message_id: null, detail: `Authenticated backup ${receipt.sqlSha256}; report publication paused`, created_at: at });
  }
  // sqlite_sequence and all unmentioned history tables are deliberately unchanged.
  return canonical(result);
}

export function assertOutboundFixture(data: Snapshot): void {
  const controls = data.campaign_outbound_control!.rows;
  assert.equal(controls.find(row => row.campaign_id === OPEN_CAMPAIGN)?.state, "OPEN");
  assert.equal(controls.find(row => row.campaign_id === STOPPED_CAMPAIGN)?.state, "STOPPED");
  assert.equal(controls.find(row => row.campaign_id === "synthetic-alpha")?.state, "STOPPED");
  assert.equal(controls.find(row => row.campaign_id === MISSING_CAMPAIGN), undefined);
  assert.equal(data.telegram_outbound_attempts!.rows.length, 4);
  assert.equal(data.telegram_outbound_invocations!.rows.length, 4);
  assert.equal(data.telegram_outbound_attempts!.rows.filter(row => row.transport_state === "HTTP_STARTED").length, 2);
  assert.ok(data.telegram_outbound_attempts!.rows.every(row => row.state === "UNCERTAIN" && row.completed_at === null));
  assert.equal(data.outbound_evidence_uses!.rows.length, 0, "No fabricated accepted external evidence");
  for (const name of ["campaign_controls", "automatic_intake_boundaries", "campaign_silent_watermarks", "outbound_manual_decisions", "report_resolutions"]) {
    assert.ok(data[name]!.rows.length > 0, `Unpopulated ${name}`);
  }
}
