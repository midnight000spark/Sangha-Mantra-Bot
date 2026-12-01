-- Campaign-wide Telegram fence. Existing work is held until signed drain evidence is used.
CREATE TABLE campaign_outbound_control (
  campaign_id TEXT PRIMARY KEY REFERENCES campaigns(id),
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'STOPPED')),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  last_transition_id TEXT NOT NULL,
  last_receipt_nonce TEXT,
  updated_at INTEGER NOT NULL,
  updated_by INTEGER,
  reason TEXT NOT NULL
);

CREATE TABLE campaign_outbound_events (
  event_id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id),
  action TEXT NOT NULL CHECK (action IN ('MIGRATION_STOP', 'INITIAL_STOP', 'INITIAL_OPEN', 'STOP', 'REOPEN', 'REOPEN_DENIED', 'ATTEMPT_RECONCILED', 'INVOCATION_RECONCILED')),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  actor_id INTEGER,
  receipt_sha256 TEXT,
  queue_pending_count INTEGER,
  detail TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  CHECK (receipt_sha256 IS NULL OR length(receipt_sha256) = 64)
);

CREATE TABLE telegram_outbound_invocations (
  invocation_id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('WEBHOOK', 'SCHEDULED', 'LOCAL')),
  event_key TEXT,
  update_id INTEGER,
  generation INTEGER NOT NULL CHECK (generation >= 0),
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'COMPLETE', 'RECONCILED')),
  outcome TEXT NOT NULL CHECK (outcome IN ('OPEN', 'NO_ADMISSION', 'ADMITTED_NO_HTTP', 'SENT', 'ACKED', 'FAILED_KNOWN', 'UNCERTAIN', 'HANDLER_ERROR', 'TASK_ERROR', 'EXTERNAL_RECONCILIATION')),
  started_at INTEGER NOT NULL,
  completed_at INTEGER,
  completed_by INTEGER,
  completion_receipt_sha256 TEXT,
  CHECK ((state = 'OPEN' AND completed_at IS NULL AND outcome = 'OPEN') OR state <> 'OPEN'),
  CHECK ((state <> 'RECONCILED' AND completed_by IS NULL AND completion_receipt_sha256 IS NULL)
      OR (state = 'RECONCILED' AND completed_by IS NOT NULL AND completion_receipt_sha256 IS NOT NULL))
);
CREATE INDEX telegram_outbound_invocations_campaign_state
  ON telegram_outbound_invocations(campaign_id, state, started_at);

CREATE TABLE telegram_outbound_attempts (
  attempt_id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id),
  operation TEXT NOT NULL CHECK (operation IN ('NOTICE', 'REPORT', 'CALLBACK_ACK', 'CHAT_LOOKUP')),
  business_key TEXT NOT NULL,
  invocation_id TEXT NOT NULL REFERENCES telegram_outbound_invocations(invocation_id),
  outbox_claim_token TEXT,
  target_chat_id INTEGER,
  gate_generation INTEGER NOT NULL CHECK (gate_generation >= 0),
  state TEXT NOT NULL CHECK (state IN ('UNCERTAIN', 'SENT', 'ACKED', 'FAILED_KNOWN')),
  transport_state TEXT NOT NULL CHECK (transport_state IN ('ADMITTED', 'HTTP_STARTED', 'FINISHED', 'RECONCILED')),
  admitted_at INTEGER NOT NULL,
  transport_started_at INTEGER,
  completed_at INTEGER,
  telegram_message_id INTEGER,
  result_code TEXT,
  receipt_sha256 TEXT,
  resolution_event_key TEXT,
  resolved_by INTEGER,
  resolved_at INTEGER,
  resolution_reason TEXT,
  CHECK ((state = 'SENT' AND telegram_message_id IS NOT NULL AND telegram_message_id > 0)
      OR (state <> 'SENT' AND telegram_message_id IS NULL)),
  CHECK ((completed_at IS NULL AND state = 'UNCERTAIN' AND result_code IS NULL
          AND transport_state IN ('ADMITTED', 'HTTP_STARTED'))
      OR (completed_at IS NOT NULL AND result_code IS NOT NULL
          AND transport_state IN ('FINISHED', 'RECONCILED'))),
  CHECK ((resolved_by IS NULL AND resolved_at IS NULL AND receipt_sha256 IS NULL
          AND resolution_event_key IS NULL AND resolution_reason IS NULL)
      OR (resolved_by IS NOT NULL AND resolved_at IS NOT NULL AND resolution_reason IS NOT NULL
          AND ((receipt_sha256 IS NOT NULL AND resolution_event_key IS NULL)
            OR (receipt_sha256 IS NULL AND resolution_event_key IS NOT NULL))))
);
CREATE INDEX telegram_outbound_attempts_campaign_state
  ON telegram_outbound_attempts(campaign_id, state, transport_state, completed_at);
CREATE INDEX telegram_outbound_attempts_business
  ON telegram_outbound_attempts(campaign_id, operation, business_key, admitted_at);
CREATE UNIQUE INDEX telegram_outbound_attempts_callback_once
  ON telegram_outbound_attempts(campaign_id, operation, business_key) WHERE operation = 'CALLBACK_ACK';
CREATE UNIQUE INDEX telegram_outbound_attempts_resolution_event
  ON telegram_outbound_attempts(campaign_id, resolution_event_key) WHERE resolution_event_key IS NOT NULL;

CREATE TABLE outbound_evidence_uses (
  nonce TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id),
  kind TEXT NOT NULL CHECK (kind IN ('DRAIN_REOPEN', 'ATTEMPT_RESOLUTION', 'INVOCATION_COMPLETION')),
  event_key TEXT NOT NULL,
  stop_event_id TEXT,
  generation INTEGER NOT NULL CHECK (generation >= 0),
  attempt_id TEXT,
  invocation_id TEXT,
  evidence_sha256 TEXT NOT NULL CHECK (length(evidence_sha256) = 64),
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
  used_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX outbound_evidence_event_once ON outbound_evidence_uses(campaign_id, kind, event_key);

CREATE TABLE outbound_manual_decisions (
  decision_id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id),
  operation TEXT NOT NULL CHECK (operation IN ('NOTICE', 'REPORT')),
  business_key TEXT NOT NULL,
  attempt_id TEXT,
  generation INTEGER NOT NULL CHECK (generation >= 0),
  actor_id INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('SENT', 'FAILED_KNOWN')),
  telegram_message_id INTEGER,
  created_at INTEGER NOT NULL,
  CHECK ((outcome = 'SENT' AND telegram_message_id IS NOT NULL AND telegram_message_id > 0)
      OR (outcome = 'FAILED_KNOWN' AND telegram_message_id IS NULL))
);

INSERT INTO campaign_outbound_control
  (campaign_id, state, generation, last_transition_id, last_receipt_nonce, updated_at, updated_by, reason)
SELECT id, 'STOPPED', 0, 'migration:0010:' || id, NULL, 0, NULL, 'Fence installed; signed external drain evidence required'
FROM campaigns;
INSERT INTO campaign_outbound_events
  (event_id, campaign_id, action, generation, actor_id, receipt_sha256, queue_pending_count, detail, created_at)
SELECT 'migration:0010:' || id, id, 'MIGRATION_STOP', 0, NULL, NULL, NULL,
       'Outbound fence installed in STOPPED state', 0
FROM campaigns;

UPDATE notices SET publication_hold=1
WHERE state='PENDING' AND publication_hold=0;
UPDATE daily_reports SET publication_hold=1
WHERE (status='PENDING' OR (status='FAILED_KNOWN' AND retry_after IS NOT NULL)) AND publication_hold=0;

-- Legacy SENDING rows have no invocation/attempt ledger. Retain them as unknown work for
-- explicit operator reconciliation instead of letting a lease expiry become an automatic retry.
UPDATE notices SET state='UNCERTAIN',last_error='Legacy sender state at outbound fence installation; reconcile Telegram before retry',
  claim_token=NULL,claimed_at=NULL,publication_hold=1
WHERE state='SENDING';
UPDATE daily_reports SET status='UNCERTAIN',last_error='Legacy sender state at outbound fence installation; reconcile Telegram before retry',
  attempt_token=NULL,lease_until=NULL,retry_after=NULL,publication_hold=1
WHERE status='SENDING';

CREATE TRIGGER campaign_outbound_control_no_delete
BEFORE DELETE ON campaign_outbound_control
BEGIN
  SELECT RAISE(ABORT, 'Outbound control state cannot be deleted');
END;

CREATE TRIGGER campaign_outbound_control_reopen_guard
BEFORE UPDATE OF state ON campaign_outbound_control
WHEN OLD.state = 'STOPPED' AND NEW.state = 'OPEN'
BEGIN
  SELECT CASE WHEN NEW.generation <> OLD.generation + 1
    OR NOT EXISTS (
      SELECT 1 FROM campaign_outbound_events e
      WHERE e.event_id = NEW.last_transition_id AND e.campaign_id = NEW.campaign_id
        AND e.action = 'REOPEN' AND e.generation = NEW.generation
    )
    OR NOT EXISTS (
      SELECT 1 FROM outbound_evidence_uses u
      WHERE u.nonce = NEW.last_receipt_nonce AND u.campaign_id = NEW.campaign_id
        AND u.kind = 'DRAIN_REOPEN' AND u.stop_event_id = OLD.last_transition_id
        AND u.generation = OLD.generation
    )
    OR EXISTS (SELECT 1 FROM telegram_outbound_invocations i
      WHERE i.campaign_id = NEW.campaign_id AND i.state = 'OPEN')
    OR EXISTS (SELECT 1 FROM telegram_outbound_attempts a
      WHERE a.campaign_id = NEW.campaign_id AND (a.completed_at IS NULL OR a.state = 'UNCERTAIN'))
    OR EXISTS (SELECT 1 FROM notices n WHERE n.campaign_id = NEW.campaign_id
      AND (n.state IN ('SENDING', 'UNCERTAIN') OR (n.state = 'PENDING' AND n.publication_hold = 0)))
    OR EXISTS (SELECT 1 FROM daily_reports r WHERE r.campaign_id = NEW.campaign_id
      AND (r.status IN ('SENDING', 'UNCERTAIN')
        OR ((r.status = 'PENDING' OR (r.status = 'FAILED_KNOWN' AND r.retry_after IS NOT NULL))
          AND r.publication_hold = 0)))
    THEN RAISE(ABORT, 'Outbound reopen requires signed and complete reconciliation') END;
END;

CREATE TRIGGER campaign_outbound_events_no_update
BEFORE UPDATE ON campaign_outbound_events
BEGIN
  SELECT RAISE(ABORT, 'Outbound control events are append-only');
END;
CREATE TRIGGER campaign_outbound_events_no_delete
BEFORE DELETE ON campaign_outbound_events
BEGIN
  SELECT RAISE(ABORT, 'Outbound control events are append-only');
END;

CREATE TRIGGER telegram_outbound_invocations_update_guard
BEFORE UPDATE ON telegram_outbound_invocations
WHEN OLD.state <> 'OPEN'
  OR OLD.invocation_id <> NEW.invocation_id
  OR OLD.campaign_id <> NEW.campaign_id
  OR OLD.trigger_kind <> NEW.trigger_kind
  OR OLD.generation <> NEW.generation
  OR OLD.started_at <> NEW.started_at
  OR (OLD.event_key IS NOT NULL AND NEW.event_key IS NOT OLD.event_key)
  OR (OLD.update_id IS NOT NULL AND NEW.update_id IS NOT OLD.update_id)
  OR NOT (
    (NEW.state = 'OPEN' AND OLD.event_key IS NULL AND NEW.event_key IS NOT NULL
      AND NEW.outcome = 'OPEN' AND NEW.completed_at IS NULL AND NEW.completed_by IS NULL
      AND NEW.completion_receipt_sha256 IS NULL)
    OR (NEW.state = 'COMPLETE' AND NEW.outcome <> 'OPEN' AND NEW.completed_at IS NOT NULL AND NEW.completed_by IS NULL
      AND NEW.completion_receipt_sha256 IS NULL)
    OR (NEW.state = 'RECONCILED' AND NEW.completed_at IS NOT NULL AND NEW.completed_by IS NOT NULL
      AND NEW.completion_receipt_sha256 IS NOT NULL)
  )
  OR (NEW.state = 'RECONCILED' AND (NEW.outcome <> 'EXTERNAL_RECONCILIATION' OR NOT EXISTS (
    SELECT 1 FROM outbound_evidence_uses u WHERE u.campaign_id = NEW.campaign_id
      AND u.kind = 'INVOCATION_COMPLETION' AND u.invocation_id = NEW.invocation_id
      AND u.generation = NEW.generation AND u.evidence_sha256 = NEW.completion_receipt_sha256
  )))
BEGIN
  SELECT RAISE(ABORT, 'Invocation completion is immutable or unaudited');
END;
CREATE TRIGGER telegram_outbound_invocations_no_delete
BEFORE DELETE ON telegram_outbound_invocations
BEGIN
  SELECT RAISE(ABORT, 'Outbound invocation evidence cannot be deleted');
END;

CREATE TRIGGER telegram_outbound_attempts_admission_guard
BEFORE INSERT ON telegram_outbound_attempts
WHEN NOT EXISTS (
  SELECT 1 FROM campaign_outbound_control c JOIN telegram_outbound_invocations i
    ON i.invocation_id = NEW.invocation_id AND i.campaign_id = c.campaign_id
  WHERE c.campaign_id = NEW.campaign_id AND c.state = 'OPEN' AND c.generation = NEW.gate_generation
    AND i.state = 'OPEN' AND i.generation = NEW.gate_generation
)
BEGIN
  SELECT RAISE(ABORT, 'Outbound STOP or stale invocation');
END;

CREATE TRIGGER telegram_outbound_attempts_update_guard
BEFORE UPDATE ON telegram_outbound_attempts
WHEN OLD.state <> 'UNCERTAIN'
  OR OLD.attempt_id <> NEW.attempt_id
  OR OLD.campaign_id <> NEW.campaign_id
  OR OLD.operation <> NEW.operation
  OR OLD.business_key <> NEW.business_key
  OR OLD.invocation_id <> NEW.invocation_id
  OR OLD.outbox_claim_token IS NOT NEW.outbox_claim_token
  OR OLD.target_chat_id IS NOT NEW.target_chat_id
  OR OLD.gate_generation <> NEW.gate_generation
  OR OLD.admitted_at <> NEW.admitted_at
  OR (OLD.transport_state = 'ADMITTED' AND NEW.transport_state = 'HTTP_STARTED'
    AND NOT EXISTS (SELECT 1 FROM campaign_outbound_control c JOIN telegram_outbound_invocations i
      ON i.invocation_id = NEW.invocation_id AND i.campaign_id = c.campaign_id
      WHERE c.campaign_id = NEW.campaign_id AND c.state = 'OPEN' AND c.generation = NEW.gate_generation
        AND i.state = 'OPEN' AND i.generation = NEW.gate_generation))
  OR NOT ((OLD.transport_state = 'ADMITTED' AND NEW.transport_state IN ('HTTP_STARTED', 'FINISHED', 'RECONCILED'))
       OR (OLD.transport_state = 'HTTP_STARTED' AND NEW.transport_state IN ('FINISHED', 'RECONCILED'))
       OR (OLD.transport_state = 'FINISHED' AND NEW.transport_state = 'RECONCILED'))
  OR (OLD.transport_state IN ('ADMITTED', 'HTTP_STARTED') AND NEW.transport_state = 'RECONCILED'
    AND NOT EXISTS (SELECT 1 FROM outbound_evidence_uses u
      WHERE u.nonce = NEW.resolution_event_key AND u.kind = 'ATTEMPT_RESOLUTION'
        AND u.attempt_id = NEW.attempt_id AND u.invocation_id = NEW.invocation_id
        AND u.generation = NEW.gate_generation))
  OR (OLD.transport_state = 'FINISHED' AND NEW.transport_state = 'RECONCILED'
    AND NOT EXISTS (SELECT 1 FROM outbound_evidence_uses u
      WHERE u.nonce = NEW.resolution_event_key AND u.kind = 'ATTEMPT_RESOLUTION' AND u.attempt_id = NEW.attempt_id)
    AND NOT EXISTS (SELECT 1 FROM outbound_manual_decisions d
      WHERE d.decision_id = NEW.resolution_event_key AND d.attempt_id = NEW.attempt_id))
  OR (OLD.completed_at IS NOT NULL AND NEW.resolved_by IS NULL)
  OR (NEW.transport_state = 'FINISHED' AND NEW.operation = 'NOTICE' AND NOT EXISTS (
    SELECT 1 FROM notices n WHERE n.campaign_id = NEW.campaign_id AND n.notice_key = NEW.business_key
      AND ((n.state = NEW.state AND n.sent_message_id IS NEW.telegram_message_id
            AND n.claim_token IS NULL)
        OR (NEW.state = 'FAILED_KNOWN' AND NEW.result_code = 'KNOWN_LOCAL_NON_SEND'
            AND n.state = 'PENDING' AND n.publication_hold = 1 AND n.claim_token IS NULL))))
  OR (NEW.transport_state = 'FINISHED' AND NEW.operation = 'REPORT' AND NOT EXISTS (
    SELECT 1 FROM daily_reports r WHERE r.campaign_id = NEW.campaign_id AND r.day = NEW.business_key
      AND ((r.status = NEW.state AND r.telegram_message_id IS NEW.telegram_message_id
            AND r.attempt_token IS NULL)
        OR (NEW.state = 'FAILED_KNOWN' AND NEW.result_code = 'KNOWN_LOCAL_NON_SEND'
            AND r.status = 'PENDING' AND r.publication_hold = 1 AND r.attempt_token IS NULL))))
BEGIN
  SELECT RAISE(ABORT, 'Outbound attempt transition is invalid or unaudited');
END;
CREATE TRIGGER telegram_outbound_attempts_no_delete
BEFORE DELETE ON telegram_outbound_attempts
BEGIN
  SELECT RAISE(ABORT, 'Outbound attempts are immutable evidence');
END;

CREATE TRIGGER outbound_evidence_uses_no_update
BEFORE UPDATE ON outbound_evidence_uses
BEGIN
  SELECT RAISE(ABORT, 'Outbound evidence uses are append-only');
END;
CREATE TRIGGER outbound_evidence_uses_no_delete
BEFORE DELETE ON outbound_evidence_uses
BEGIN
  SELECT RAISE(ABORT, 'Outbound evidence uses are append-only');
END;
CREATE TRIGGER outbound_manual_decisions_no_update
BEFORE UPDATE ON outbound_manual_decisions
BEGIN
  SELECT RAISE(ABORT, 'Manual outbound decisions are append-only');
END;
CREATE TRIGGER outbound_manual_decisions_no_delete
BEFORE DELETE ON outbound_manual_decisions
BEGIN
  SELECT RAISE(ABORT, 'Manual outbound decisions are append-only');
END;
CREATE TRIGGER report_resolutions_no_update
BEFORE UPDATE ON report_resolutions
BEGIN
  SELECT RAISE(ABORT, 'Report resolutions are append-only evidence');
END;
CREATE TRIGGER report_resolutions_no_delete
BEFORE DELETE ON report_resolutions
BEGIN
  SELECT RAISE(ABORT, 'Report resolutions are append-only evidence');
END;
