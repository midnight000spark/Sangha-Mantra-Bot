import assert from "node:assert/strict";

export type Cell = string | number | null;
export type Row = Record<string, Cell>;
export type Snapshot = Record<string, { columns: string[]; rows: Row[] }>;

const CAMPAIGNS = [
  { id: "synthetic-alpha", chat: -1101, amount: 5000, override: 125 },
  { id: "synthetic-beta", chat: -1102, amount: 7000, override: 225 },
];
const STATES = ["SENT", "PENDING", "SENDING", "UNCERTAIN", "FAILED_KNOWN", "FAILED_KNOWN"];
const LEGACY_ERROR = "Legacy sender state at outbound fence installation; reconcile Telegram before retry";
const literal = (value: Cell): string => value === null ? "NULL"
  : typeof value === "number" ? String(value) : `'${value.replaceAll("'", "''")}'`;

function insert(table: string, columns: string[], rows: Cell[][]): string {
  return `INSERT INTO ${table}(${columns.join(",")}) VALUES\n${rows.map(row => `(${row.map(literal).join(",")})`).join(",\n")};`;
}

// Nothing here models a restore: all states are inserted directly after native 0006.
export function fixture(): string {
  const statements = CAMPAIGNS.flatMap((campaign, index) => {
    const contributionRows: Cell[][] = [
      [campaign.chat, 1, campaign.id, 1794300000, "2026-11-10", 71 + index, campaign.amount, "VALID", 1794300000, 0, null, `${campaign.id}:1`, 1794300000000],
      [campaign.chat, 2, campaign.id, 1794300000, "2026-11-10", null, 500, "VALID", 1794300000, 0, 0, `${campaign.id}:2`, 1794300000001],
      [campaign.chat, 3, campaign.id, 1794300000, "2026-11-10", 71 + index, 900, "REVIEW", 1794300000, 1, campaign.override, `${campaign.id}:3`, 1794300000001],
      [campaign.chat, 4, campaign.id, 1794300000, "2026-11-10", null, 800, "REVIEW", 1794300000, 0, null, `${campaign.id}:4`, 1794300000000],
      [campaign.chat, 5, campaign.id, 1794300000, "2026-11-10", null, 0, "INVALID", 1794300000, 1, null, `${campaign.id}:5`, 1794300000000],
    ];
    return [
      insert("campaigns", ["id", "timezone", "start_day", "goal", "report_chat_id", "goal_reached_at"],
        [[campaign.id, "Europe/Moscow", "2026-11-01", 1000000, campaign.chat, null]]),
      insert("chat_aliases", ["chat_id", "campaign_id"], [[campaign.chat, campaign.id]]),
      insert("contributions", ["source_chat_id", "message_id", "campaign_id", "original_date", "local_day", "user_id", "source_amount", "source_state", "version_date", "is_edit", "override_amount", "last_event_key", "updated_at"], contributionRows),
      `INSERT INTO event_log(event_key,nonce,update_id,source_chat_id,message_id,campaign_id,original_date,local_day,user_id,version_date,is_edit,source_amount,source_state,reason,outcome,old_amount,new_amount,received_at)
       SELECT last_event_key,last_event_key,message_id,source_chat_id,message_id,campaign_id,original_date,local_day,user_id,version_date,is_edit,source_amount,source_state,
       CASE WHEN source_state='REVIEW' THEN 'Synthetic review' ELSE NULL END,
       CASE WHEN source_state='REVIEW' THEN 'NEEDS_REVIEW' ELSE 'APPLIED' END,0,
       CASE WHEN source_state='REVIEW' THEN 0 ELSE source_amount END,1794300000000
       FROM contributions WHERE campaign_id=${literal(campaign.id)} ORDER BY message_id;`,
      `INSERT INTO admin_adjustments(adjustment_key,nonce,actor_id,source_chat_id,message_id,action,amount,old_amount,new_amount,reason,created_at)
       SELECT 'adjust:'||last_event_key,'adjust:'||last_event_key,42,source_chat_id,message_id,'OVERRIDE',override_amount,
       CASE WHEN source_state='REVIEW' THEN 0 ELSE source_amount END,effective_amount,'Synthetic correction',updated_at
       FROM contributions WHERE campaign_id=${literal(campaign.id)} AND override_amount IS NOT NULL ORDER BY message_id;`,
      insert("daily_reports", ["campaign_id", "day", "timezone", "period_start", "period_end", "snapshot_at", "day_total", "total", "correction", "goal", "target_chat_id", "body", "status", "attempt_token", "lease_until", "attempt_count", "retry_after", "telegram_message_id", "last_error", "updated_at"],
        STATES.map((state, i) => [campaign.id, `2026-11-0${i + 1}`, "Europe/Moscow", 1793480400 + i * 86400, 1793566800 + i * 86400,
          1793567100000 + i * 86400000, 1000 + i, 60000 + index * 10000 + i, i - 2, 1000000, campaign.chat,
          `Synthetic immutable snapshot ${campaign.id} ${i}`, state,
          state === "SENT" || state === "SENDING" ? `historical-report-${campaign.id}-${i}` : null,
          state === "SENT" || state === "SENDING" ? 1794300060000 : null, state === "PENDING" ? 0 : 2,
          i === 5 || state === "SENDING" ? 1794300070000 : null,
          state === "SENT" ? 901 + index : null, state === "FAILED_KNOWN" ? "Synthetic failure" : null, 1794300000000 + i])),
      insert("notices", ["notice_key", "campaign_id", "chat_id", "reply_message_id", "body", "state", "claim_token", "claimed_at", "sent_message_id", "last_error", "created_at", "reply_markup"],
        STATES.slice(0, 5).map((state, i) => [`rejected:${campaign.id}:${i}`, campaign.id, campaign.chat, i + 1,
          `Synthetic notice ${i}`, state, state === "SENT" || state === "SENDING" ? `historical-notice-${campaign.id}-${i}` : null,
          state === "SENT" || state === "SENDING" ? 1794300000000 : null, state === "SENT" ? 801 + index : null,
          state === "FAILED_KNOWN" ? "Synthetic failure" : null, 1794300000000 + i, null])),
      insert("operational_events", ["event_key", "campaign_id", "update_id", "kind", "actor_id", "source_chat_id", "message_id", "detail", "created_at"],
        [[`${campaign.id}:operation`, campaign.id, 101 + index, "SYNTHETIC", 42, campaign.chat, 1, "Synthetic existing audit", 1794300000000]]),
      insert("bot_membership", ["chat_id", "campaign_id", "status", "can_send_messages", "event_date", "updated_at"],
        [[campaign.chat, campaign.id, "member", 1, 1794300000, 1794300000000]]),
      insert("system_heartbeat", ["campaign_id", "last_cron_at", "last_webhook_at"], [[campaign.id, 1794300000000, null]]),
      insert("admin_sessions", ["id", "campaign_id", "actor_id", "private_chat_id", "source_chat_id", "message_id", "target_revision", "state", "amount", "prompt_key", "created_at", "expires_at"],
        [[`${campaign.id}:session`, campaign.id, 42, 42, campaign.chat, 2, "synthetic-revision", "DONE", 0, null, 1794300000000, 1794300060000]]),
      insert("admin_ui_events", ["event_key", "nonce", "campaign_id", "actor_id", "private_chat_id", "session_id", "action", "outcome", "detail", "created_at"],
        [[`${campaign.id}:ui`, `${campaign.id}:ui`, campaign.id, 42, 42, `${campaign.id}:session`, "OVERRIDE", "APPLIED", "Synthetic correction", 1794300000001]]),
    ];
  });
  statements.push(insert("deployment_identity", ["singleton", "environment", "database_id", "campaign_id", "bot_id", "source_chat_ids", "report_chat_id"],
    [[1, "test", "00000000-0000-4000-8000-000000000003", "synthetic-alpha", 123456, "-1101", -1101]]));
  return statements.join("\n");
}

const NEW_TABLES: Record<number, Record<string, string[]>> = {
  7: {
    campaign_controls: ["campaign_id", "silent", "changed_at", "changed_by", "held_reports_through", "notices_not_before"],
    automatic_intake_boundaries: ["campaign_id", "chat_id", "first_message_id", "original_not_before", "reason", "approved_by", "created_at"],
  },
  8: { campaign_silent_watermarks: ["campaign_id", "actor_id", "source_chat_id", "command_at", "message_id", "silent", "nonce"] },
  10: {
    campaign_outbound_control: ["campaign_id", "state", "generation", "last_transition_id", "last_receipt_nonce", "updated_at", "updated_by", "reason"],
    campaign_outbound_events: ["event_id", "campaign_id", "action", "generation", "actor_id", "receipt_sha256", "queue_pending_count", "detail", "created_at"],
    telegram_outbound_invocations: ["invocation_id", "campaign_id", "trigger_kind", "event_key", "update_id", "generation", "state", "outcome", "started_at", "completed_at", "completed_by", "completion_receipt_sha256"],
    telegram_outbound_attempts: ["attempt_id", "campaign_id", "operation", "business_key", "invocation_id", "outbox_claim_token", "target_chat_id", "gate_generation", "state", "transport_state", "admitted_at", "transport_started_at", "completed_at", "telegram_message_id", "result_code", "receipt_sha256", "resolution_event_key", "resolved_by", "resolved_at", "resolution_reason"],
    outbound_evidence_uses: ["nonce", "campaign_id", "kind", "event_key", "stop_event_id", "generation", "attempt_id", "invocation_id", "evidence_sha256", "payload_sha256", "used_at"],
    outbound_manual_decisions: ["decision_id", "campaign_id", "operation", "business_key", "attempt_id", "generation", "actor_id", "outcome", "telegram_message_id", "created_at"],
  },
};

function extend(snapshot: Snapshot, table: string, name: string, value: Cell): void {
  const saved = snapshot[table];
  assert.ok(saved, `Missing ${table}`);
  saved.columns.push(name);
  saved.rows = saved.rows.map(row => ({ ...row, [name]: value }));
}

function fence(snapshot: Snapshot): void {
  const campaigns = snapshot.campaigns!.rows;
  snapshot.campaign_outbound_control!.rows = campaigns.map(row => ({ campaign_id: row.id!, state: "STOPPED", generation: 0,
    last_transition_id: `migration:0010:${row.id}`, last_receipt_nonce: null, updated_at: 0, updated_by: null,
    reason: "Fence installed; signed external drain evidence required" }));
  snapshot.campaign_outbound_events!.rows = campaigns.map(row => ({ event_id: `migration:0010:${row.id}`, campaign_id: row.id!,
    action: "MIGRATION_STOP", generation: 0, actor_id: null, receipt_sha256: null, queue_pending_count: null,
    detail: "Outbound fence installed in STOPPED state", created_at: 0 }));
  snapshot.notices!.rows = snapshot.notices!.rows.map(row => {
    if (row.state === "SENDING") return { ...row, state: "UNCERTAIN", last_error: LEGACY_ERROR, claim_token: null, claimed_at: null, publication_hold: 1 };
    return row.state === "PENDING" ? { ...row, publication_hold: 1 } : row;
  });
  const audit = snapshot.report_audit!.rows;
  let auditId = Math.max(0, ...audit.map(row => Number(row.id)));
  snapshot.daily_reports!.rows = snapshot.daily_reports!.rows.map(row => {
    if (row.status === "SENDING") {
      audit.push({ id: ++auditId, campaign_id: row.campaign_id!, day: row.day!, at: row.updated_at!, from_state: "SENDING",
        to_state: "UNCERTAIN", attempt_token: null, target_chat_id: row.target_chat_id!, error: LEGACY_ERROR });
      return { ...row, status: "UNCERTAIN", last_error: LEGACY_ERROR, attempt_token: null, lease_until: null, retry_after: null, publication_hold: 1 };
    }
    return row.status === "PENDING" || (row.status === "FAILED_KNOWN" && row.retry_after !== null)
      ? { ...row, publication_hold: 1 } : row;
  });
}

// An independent projection of the data effects in 0007–0010, never SQL execution
// or a replacement migration ledger. Every old field remains in the comparison.
export function expected(before: Snapshot, migration: number): Snapshot {
  const result = structuredClone(before);
  for (const [name, columns] of Object.entries(NEW_TABLES[migration] ?? {})) result[name] = { columns, rows: [] };
  if (migration === 7) {
    extend(result, "notices", "publication_hold", 0);
    extend(result, "daily_reports", "publication_hold", 0);
  }
  if (migration === 9) extend(result, "notices", "source_event_key", null);
  if (migration === 10) fence(result);
  return result;
}

export function totals(snapshot: Snapshot): Row[] {
  return snapshot.campaigns!.rows.map(campaign => {
    const rows = snapshot.contributions!.rows.filter(row => row.campaign_id === campaign.id);
    const total = rows.reduce((sum, row) => {
      // Do not use truthiness: an explicit override of zero is authoritative.
      const effective = row.override_amount !== null ? Number(row.override_amount)
        : row.source_state === "REVIEW" ? 0 : Number(row.source_amount);
      assert.equal(row.effective_amount, effective, `Generated amount ${row.last_event_key}`);
      return sum + effective;
    }, 0);
    return { campaign_id: campaign.id!, total: String(total) };
  });
}

export function assertFixture(snapshot: Snapshot): void {
  assert.deepEqual(totals(snapshot), [
    { campaign_id: "synthetic-alpha", total: "5125" }, { campaign_id: "synthetic-beta", total: "7225" },
  ]);
  assert.equal(snapshot.contributions!.rows.filter(row => row.override_amount === null).length, 6);
  assert.equal(snapshot.contributions!.rows.filter(row => row.override_amount === 0).length, 2);
  assert.equal(snapshot.contributions!.rows.filter(row => Number(row.override_amount) > 0).length, 2);
  assert.equal(snapshot.event_log!.rows.length, 10);
  assert.equal(snapshot.admin_adjustments!.rows.length, 4);
  assert.deepEqual(snapshot.recovery_state!.rows, []);
  assert.equal(snapshot.daily_reports!.rows.length, 12);
  assert.equal(snapshot.notices!.rows.length, 10);
}
