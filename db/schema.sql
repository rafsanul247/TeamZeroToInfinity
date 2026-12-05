-- ============================================================================
-- CHA-BAGAN OPS AI - PostgreSQL Schema (PostgreSQL 15/16+)
-- All timestamps stored in UTC (TIMESTAMPTZ). Display in Asia/Dhaka (+06:00).
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN
  CREATE TYPE incident_status AS ENUM (
    'DETECTED',
    'ATTRIBUTING',
    'ATTRIBUTED',
    'NEEDS_REVIEW',
    'PLANNING',
    'AWAITING_APPROVAL',
    'EXECUTING',
    'VERIFYING',
    'RESOLVED',
    'ESCALATED'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE severity_level AS ENUM ('SEV-1', 'SEV-2', 'SEV-3', 'UNATTRIBUTED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE autonomy_level AS ENUM ('L0', 'L1', 'L2', 'L3');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE ladder_level AS ENUM (
    'retry_with_backoff',
    'refresh',
    'circuit_break',
    'fall_back',
    'roll_back',
    'quarantine',
    'escalate'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE idempotency_class AS ENUM ('idempotent', 'non_idempotent', 'irreversible');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE approval_state AS ENUM ('NOT_REQUIRED', 'PENDING', 'APPROVED', 'REJECTED', 'TIMED_OUT', 'ESCALATED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE change_source AS ENUM ('git', 'gitops', 'k8s_audit', 'feature_flag');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE budgeting_method AS ENUM ('occurrences', 'timeslices');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ----------------------------------------------------------------------------
-- 1. SCENARIO RUNS & CONFIGURATION
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS scenario_runs (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code              TEXT NOT NULL,
  reading_mode      TEXT NOT NULL DEFAULT 'corrected',
  title             TEXT NOT NULL,
  window_start      TIMESTAMPTZ NOT NULL,
  window_end        TIMESTAMPTZ NOT NULL,
  step_seconds      INTEGER NOT NULL DEFAULT 60,
  requests_per_sec  INTEGER,
  context_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS services (
  id                TEXT PRIMARY KEY,
  display_name      TEXT NOT NULL,
  owning_team       TEXT NOT NULL,
  on_edge_path      BOOLEAN NOT NULL DEFAULT FALSE,
  measured_at       TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS service_dependencies (
  caller_service    TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  callee_service    TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  is_critical_path  BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (caller_service, callee_service)
);

CREATE TABLE IF NOT EXISTS slo_configs (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id            TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  sli_type              TEXT NOT NULL DEFAULT 'availability',
  objective             DOUBLE PRECISION NOT NULL CHECK (objective > 0 AND objective < 1),
  latency_threshold_ms  INTEGER,
  window_days           INTEGER NOT NULL DEFAULT 30,
  budgeting_method      budgeting_method NOT NULL DEFAULT 'occurrences',
  min_traffic_rps       DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  exclusions_config     JSONB NOT NULL DEFAULT '[]'::jsonb,
  burn_rate_ladder      JSONB NOT NULL DEFAULT '[]'::jsonb,
  safety_config         JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (service_id, sli_type)
);

CREATE TABLE IF NOT EXISTS platform_settings (
  key               TEXT PRIMARY KEY,
  value_json        JSONB NOT NULL,
  updated_by        TEXT NOT NULL DEFAULT 'system',
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- 2. IMMUTABLE TELEMETRY & OBSERVATIONS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS request_observations (
  id                BIGSERIAL PRIMARY KEY,
  run_id            UUID NOT NULL REFERENCES scenario_runs(id) ON DELETE CASCADE,
  external_id       TEXT NOT NULL,
  observed_at       TIMESTAMPTZ NOT NULL,
  route             TEXT NOT NULL,
  service_id        TEXT NOT NULL,
  outcome           TEXT NOT NULL,
  attempt_number    INTEGER NOT NULL DEFAULT 1,
  is_canary         BOOLEAN NOT NULL DEFAULT FALSE,
  mesh_rejected     BOOLEAN NOT NULL DEFAULT FALSE,
  latency_ms        INTEGER NOT NULL,
  UNIQUE (run_id, external_id)
);
CREATE INDEX IF NOT EXISTS idx_req_obs_run_svc_time ON request_observations (run_id, service_id, observed_at);
CREATE INDEX IF NOT EXISTS idx_req_obs_flags ON request_observations (run_id, is_canary, mesh_rejected, attempt_number, outcome);

CREATE TABLE IF NOT EXISTS counter_series (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id            UUID NOT NULL REFERENCES scenario_runs(id) ON DELETE CASCADE,
  metric_name       TEXT NOT NULL,
  metric_type       TEXT NOT NULL DEFAULT 'counter',
  labels            JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_counter_series_labels ON counter_series USING GIN (labels);
CREATE INDEX IF NOT EXISTS idx_counter_series_run_name ON counter_series (run_id, metric_name);

CREATE TABLE IF NOT EXISTS counter_points (
  series_id         UUID NOT NULL REFERENCES counter_series(id) ON DELETE CASCADE,
  bucket_idx        INTEGER NOT NULL,
  ts                TIMESTAMPTZ NOT NULL,
  value             DOUBLE PRECISION,
  PRIMARY KEY (series_id, bucket_idx)
);
CREATE INDEX IF NOT EXISTS idx_counter_points_ts ON counter_points (series_id, ts);

CREATE TABLE IF NOT EXISTS metric_series (
  id                BIGSERIAL PRIMARY KEY,
  run_id            UUID NOT NULL REFERENCES scenario_runs(id) ON DELETE CASCADE,
  external_id       TEXT NOT NULL,
  name              TEXT NOT NULL,
  labels            JSONB NOT NULL DEFAULT '{}'::jsonb,
  window_start      TIMESTAMPTZ NOT NULL,
  window_end        TIMESTAMPTZ NOT NULL,
  value             DOUBLE PRECISION NOT NULL,
  UNIQUE (run_id, external_id)
);

CREATE TABLE IF NOT EXISTS log_lines (
  id                BIGSERIAL PRIMARY KEY,
  run_id            UUID NOT NULL REFERENCES scenario_runs(id) ON DELETE CASCADE,
  external_id       TEXT NOT NULL,
  logged_at         TIMESTAMPTZ NOT NULL,
  service_name      TEXT NOT NULL,
  level             TEXT NOT NULL,
  message           TEXT NOT NULL,
  trace_id          TEXT,
  request_id        TEXT,
  response_flags    TEXT,
  upstream_cluster  TEXT,
  reporter          TEXT,
  injection_flagged BOOLEAN NOT NULL DEFAULT FALSE,
  raw_attributes    JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (run_id, external_id)
);
CREATE INDEX IF NOT EXISTS idx_logs_trace_req ON log_lines (run_id, trace_id, request_id);

CREATE TABLE IF NOT EXISTS trace_spans (
  id                BIGSERIAL PRIMARY KEY,
  run_id            UUID NOT NULL REFERENCES scenario_runs(id) ON DELETE CASCADE,
  external_id       TEXT NOT NULL,
  trace_id          TEXT NOT NULL,
  span_id           TEXT NOT NULL,
  parent_span_id    TEXT,
  service_name      TEXT NOT NULL,
  span_kind         TEXT NOT NULL,
  status_code       TEXT NOT NULL,
  is_orphan         BOOLEAN NOT NULL DEFAULT FALSE,
  attributes        JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (run_id, external_id)
);
CREATE INDEX IF NOT EXISTS idx_spans_trace ON trace_spans (run_id, trace_id, span_id);

CREATE TABLE IF NOT EXISTS change_events (
  id                BIGSERIAL PRIMARY KEY,
  run_id            UUID NOT NULL REFERENCES scenario_runs(id) ON DELETE CASCADE,
  external_id       TEXT NOT NULL,
  source            change_source NOT NULL,
  occurred_at       TIMESTAMPTZ NOT NULL,
  merged_at         TIMESTAMPTZ,
  synced_at         TIMESTAMPTZ,
  repository        TEXT,
  path              TEXT,
  object_kind       TEXT,
  object_name       TEXT,
  field_path        TEXT,
  previous_value    TEXT,
  current_value     TEXT,
  commit_sha        TEXT,
  author            TEXT,
  merged_by         TEXT,
  service_account   TEXT,
  signed            BOOLEAN,
  is_squash         BOOLEAN DEFAULT FALSE,
  is_bot            BOOLEAN DEFAULT FALSE,
  is_emergency      BOOLEAN NOT NULL DEFAULT FALSE,
  change_record_id  TEXT,
  message           TEXT,
  injection_flagged BOOLEAN NOT NULL DEFAULT FALSE,
  raw_payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (run_id, external_id)
);
CREATE INDEX IF NOT EXISTS idx_changes_run_time ON change_events (run_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_changes_object ON change_events (run_id, object_kind, object_name);

-- ----------------------------------------------------------------------------
-- 3. INCIDENTS, EVIDENCE LINKS & ATTRIBUTIONS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS incidents (
  id                     TEXT PRIMARY KEY,
  run_id                 UUID NOT NULL REFERENCES scenario_runs(id) ON DELETE CASCADE,
  service_id             TEXT NOT NULL,
  summary                TEXT NOT NULL,
  severity               severity_level NOT NULL DEFAULT 'UNATTRIBUTED',
  severity_reason        TEXT NOT NULL,
  status                 incident_status NOT NULL DEFAULT 'DETECTED',
  processing_state       TEXT NOT NULL DEFAULT 'PENDING',
  autonomy               autonomy_level NOT NULL DEFAULT 'L1',
  user_visible_err_rate  DOUBLE PRECISION,
  internal_err_rate      DOUBLE PRECISION,
  retry_amplification    DOUBLE PRECISION,
  burn_rate_short        DOUBLE PRECISION,
  burn_rate_long         DOUBLE PRECISION,
  burn_tier              INTEGER,
  exclusions_breakdown   JSONB NOT NULL DEFAULT '{}'::jsonb,
  blast_radius           JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_budget_consumed  DOUBLE PRECISION NOT NULL DEFAULT 0,
  error_budget_remaining DOUBLE PRECISION NOT NULL DEFAULT 1,
  recurrence_of_id       TEXT REFERENCES incidents(id),
  reopened_count         INTEGER NOT NULL DEFAULT 0,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents (status, severity);

CREATE TABLE IF NOT EXISTS incident_observations (
  incident_id       TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  obs_kind          TEXT NOT NULL CHECK (obs_kind IN ('metric', 'log', 'span', 'change', 'request_window')),
  obs_external_id   TEXT NOT NULL,
  role_in_incident  TEXT NOT NULL DEFAULT 'supporting',
  linked_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (incident_id, obs_kind, obs_external_id)
);

CREATE TABLE IF NOT EXISTS attributions (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id           TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  is_active             BOOLEAN NOT NULL DEFAULT TRUE,
  declined_insufficient BOOLEAN NOT NULL DEFAULT FALSE,
  missing_evidence      JSONB NOT NULL DEFAULT '[]'::jsonb,
  object_kind           TEXT,
  object_name           TEXT,
  field_path            TEXT,
  previous_value        TEXT,
  current_value         TEXT,
  change_event_id       BIGINT REFERENCES change_events(id) ON DELETE SET NULL,
  commit_sha            TEXT,
  failure_mechanism     TEXT,
  narrative             TEXT NOT NULL,
  ruled_out             JSONB NOT NULL DEFAULT '[]'::jsonb,
  candidates_ranked     JSONB NOT NULL DEFAULT '[]'::jsonb,
  evidence_links        JSONB NOT NULL DEFAULT '[]'::jsonb,
  proposed_by           TEXT NOT NULL,
  confirmed_by          TEXT,
  confirmed_at          TIMESTAMPTZ,
  correction_note       TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- 4. REMEDIATION PLANS, SAGA, IDEMPOTENCY
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS remediation_plans (
  id                  TEXT PRIMARY KEY,
  incident_id         TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  ladder_level        ladder_level NOT NULL,
  idempotency_class   idempotency_class NOT NULL,
  reversibility       JSONB NOT NULL,
  blast_radius        JSONB NOT NULL,
  safety_checks       JSONB NOT NULL DEFAULT '[]'::jsonb,
  requires_approval   BOOLEAN NOT NULL DEFAULT TRUE,
  approval_state      approval_state NOT NULL DEFAULT 'PENDING',
  approval_expires_at TIMESTAMPTZ,
  approved_by         TEXT,
  approved_role       TEXT,
  approval_rationale  TEXT,
  edited_from_plan_id TEXT REFERENCES remediation_plans(id),
  edit_note           TEXT,
  proposed_by         TEXT NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS remediation_actions (
  id                TEXT PRIMARY KEY,
  plan_id           TEXT NOT NULL REFERENCES remediation_plans(id) ON DELETE CASCADE,
  incident_id       TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  action_type       TEXT NOT NULL,
  target            TEXT NOT NULL,
  arguments         JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key   TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'QUEUED',
  before_state      JSONB,
  after_state       JSONB,
  refusal_reason    TEXT,
  executed_by       TEXT NOT NULL,
  executed_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS gitops_pull_requests (
  id                TEXT PRIMARY KEY,
  action_id         TEXT NOT NULL UNIQUE REFERENCES remediation_actions(id) ON DELETE CASCADE,
  incident_id       TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  repository        TEXT NOT NULL,
  file_path         TEXT NOT NULL,
  base_branch       TEXT NOT NULL,
  branch_name       TEXT NOT NULL,
  commit_sha        TEXT NOT NULL,
  object_kind       TEXT NOT NULL,
  object_name       TEXT NOT NULL,
  field_path        TEXT NOT NULL,
  before_value      TEXT NOT NULL,
  after_value       TEXT NOT NULL,
  controller_owner  TEXT NOT NULL,
  controller_status TEXT NOT NULL CHECK (controller_status IN ('SIMULATED_SYNCED', 'NEEDS_REVIEW')),
  status            TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED', 'MERGED')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS saga_steps (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  action_id         TEXT NOT NULL REFERENCES remediation_actions(id) ON DELETE CASCADE,
  step_order        INTEGER NOT NULL,
  step_name         TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'PENDING',
  compensation_cmd  TEXT,
  details           JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  idempotency_key   TEXT PRIMARY KEY,
  incident_id       TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  action_id         TEXT REFERENCES remediation_actions(id),
  request_hash      TEXT NOT NULL,
  response_status   INTEGER NOT NULL,
  response_body     JSONB NOT NULL,
  replay_count      INTEGER NOT NULL DEFAULT 0,
  last_replayed_at  TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- 5. VERIFICATION & CLOSURE INVARIANTS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS verifications (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id         TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  cause_removed       BOOLEAN NOT NULL,
  symptom_resolved    BOOLEAN NOT NULL,
  hold_seconds        INTEGER NOT NULL DEFAULT 120,
  hold_completed      BOOLEAN NOT NULL DEFAULT FALSE,
  observed_err_rate   DOUBLE PRECISION NOT NULL,
  observed_latency_ms DOUBLE PRECISION,
  passed              BOOLEAN NOT NULL,
  failure_reason      TEXT,
  verified_by         TEXT NOT NULL,
  verified_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS closures (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id           TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  verification_id       UUID NOT NULL REFERENCES verifications(id),
  recovery_summary      TEXT NOT NULL,
  error_budget_consumed DOUBLE PRECISION NOT NULL,
  closed_by             TEXT NOT NULL,
  closed_role           TEXT NOT NULL,
  closed_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  reopened_at           TIMESTAMPTZ,
  reopen_reason         TEXT
);

CREATE OR REPLACE FUNCTION enforce_resolved_invariant() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.status = 'RESOLVED' AND OLD.status <> 'RESOLVED' THEN
    IF OLD.status <> 'VERIFYING' THEN
      RAISE EXCEPTION 'Incident % can only reach RESOLVED from VERIFYING (current: %)', NEW.id, OLD.status;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM verifications v WHERE v.incident_id = NEW.id AND v.passed = TRUE) THEN
      RAISE EXCEPTION 'Incident % cannot be closed without a passed verification record', NEW.id;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM closures c WHERE c.incident_id = NEW.id AND c.reopened_at IS NULL) THEN
      RAISE EXCEPTION 'Incident % cannot be closed without an active closure record', NEW.id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_resolved_invariant ON incidents;
CREATE TRIGGER trg_enforce_resolved_invariant
BEFORE UPDATE ON incidents
FOR EACH ROW EXECUTE FUNCTION enforce_resolved_invariant();

-- ----------------------------------------------------------------------------
-- 6. IMMUTABLE AUDIT LOG & TRANSACTIONAL OUTBOX
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS history_events (
  seq               BIGSERIAL PRIMARY KEY,
  id                UUID NOT NULL DEFAULT gen_random_uuid(),
  entity_type       TEXT NOT NULL,
  entity_id         TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  actor             TEXT NOT NULL,
  actor_role        TEXT NOT NULL,
  occurred_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  before_values     JSONB,
  after_values      JSONB,
  note              TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_history_entity ON history_events (entity_id, seq);
CREATE INDEX IF NOT EXISTS idx_history_entity_time ON history_events (entity_id, occurred_at DESC);

CREATE OR REPLACE FUNCTION prevent_history_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'history_events is append-only; UPDATE and DELETE are forbidden';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_history_immutable ON history_events;
CREATE TRIGGER trg_history_immutable
BEFORE UPDATE OR DELETE ON history_events
FOR EACH ROW EXECUTE FUNCTION prevent_history_mutation();

CREATE TABLE IF NOT EXISTS transactional_outbox (
  id                BIGSERIAL PRIMARY KEY,
  aggregate_type    TEXT NOT NULL,
  aggregate_id      TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  payload           JSONB NOT NULL,
  status            TEXT NOT NULL DEFAULT 'PENDING',
  attempts          INTEGER NOT NULL DEFAULT 0,
  next_attempt_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_by         TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_outbox_poll ON transactional_outbox (status, next_attempt_at) WHERE status IN ('PENDING', 'FAILED');

CREATE TABLE IF NOT EXISTS worker_heartbeats (
  worker_id         TEXT PRIMARY KEY,
  last_seen_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  status            TEXT NOT NULL DEFAULT 'ALIVE',
  meta              JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- ----------------------------------------------------------------------------
-- 7. AGENT TRAJECTORIES, PIR & CALIBRATION
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_trajectories (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id       TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  step_number       INTEGER NOT NULL,
  role_prompt       TEXT NOT NULL,
  input_digest      TEXT NOT NULL,
  reasoning_summary TEXT NOT NULL,
  tool_name         TEXT,
  tool_arguments    JSONB,
  tool_result       JSONB,
  guardrail_layer   TEXT,
  guardrail_status  TEXT NOT NULL DEFAULT 'PASS',
  guardrail_reason  TEXT,
  duration_ms       INTEGER NOT NULL DEFAULT 0,
  tokens_used       INTEGER NOT NULL DEFAULT 0,
  model_name        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_traj_incident_step ON agent_trajectories (incident_id, step_number);

CREATE TABLE IF NOT EXISTS post_incident_reviews (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id       TEXT NOT NULL UNIQUE REFERENCES incidents(id) ON DELETE CASCADE,
  timeline_markdown TEXT NOT NULL,
  calibration_notes JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS calibration_snapshots (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  evaluated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  total_cases             INTEGER NOT NULL,
  attribution_precision   DOUBLE PRECISION NOT NULL,
  correct_abstention_rate DOUBLE PRECISION NOT NULL,
  evidence_path_validity  DOUBLE PRECISION NOT NULL,
  details                 JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- ----------------------------------------------------------------------------
-- 8. SEED DEFAULT KOLAPATA PAY SERVICES & DEPENDENCIES
-- ----------------------------------------------------------------------------
INSERT INTO services (id, display_name, owning_team, on_edge_path, measured_at) VALUES
  ('gateway-edge',        'Edge Gateway',        'TEAM-PLATFORM',   TRUE,  'gateway-edge'),
  ('payments-api',        'Payments API',        'TEAM-PAYMENTS',   TRUE,  'gateway-edge'),
  ('ledger-service',      'Ledger Core',         'TEAM-LEDGER',     TRUE,  'gateway-edge'),
  ('kyc-service',         'Identity & KYC',      'TEAM-RISK',       TRUE,  'gateway-edge'),
  ('fx-rates-service',    'FX Rates',            'TEAM-PLATFORM',   TRUE,  'gateway-edge'),
  ('fx-rates-cache',      'FX Rates Cache',      'TEAM-PLATFORM',   FALSE, NULL),
  ('settlement-service',  'Settlement',          'TEAM-SETTLEMENT', FALSE, NULL),
  ('notification-service','Notifications',       'TEAM-PLATFORM',   FALSE, NULL)
ON CONFLICT (id) DO NOTHING;

INSERT INTO service_dependencies (caller_service, callee_service, is_critical_path) VALUES
  ('gateway-edge', 'payments-api', TRUE),
  ('payments-api', 'ledger-service', TRUE),
  ('payments-api', 'kyc-service', TRUE),
  ('payments-api', 'fx-rates-service', TRUE),
  ('payments-api', 'notification-service', FALSE),
  ('settlement-service', 'fx-rates-cache', FALSE),
  ('settlement-service', 'ledger-service', FALSE)
ON CONFLICT DO NOTHING;

INSERT INTO platform_settings (key, value_json, updated_by) VALUES
  ('adapters', '{"telemetry":"fixture","reasoning":"rules","remediation":"simulated"}'::jsonb, 'system'),
  ('agent_control', '{"kill_switch":false,"default_autonomy":"L1","max_agent_steps":12,"max_tool_calls":30,"max_identical_plans":2,"max_actions_per_hour":3}'::jsonb, 'system'),
  ('reading_mode', '{"mode":"corrected"}'::jsonb, 'system')
ON CONFLICT (key) DO NOTHING;
