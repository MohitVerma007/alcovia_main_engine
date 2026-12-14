-- =====================================================================
-- Alcovia Zero-Touch Onboarding Engine : PostgreSQL schema (v2.1: config/templates/demo CRO moved to seed.sql; notifications.vars added)
-- Rules: all timestamps are TIMESTAMPTZ (UTC). IST is applied only in
-- application code when evaluating quiet hours.
-- =====================================================================
CREATE EXTENSION IF NOT EXISTS pgcrypto;   -- gen_random_uuid()

-- ---------------------------------------------------------------------
-- 0. Virtual clock (fast-forward time for demo). App code must ALWAYS use
--    virtual_now() instead of now().
-- ---------------------------------------------------------------------
CREATE TABLE system_clock (
  id             SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  offset_seconds BIGINT NOT NULL DEFAULT 0,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO system_clock (id) VALUES (1);

CREATE FUNCTION virtual_now() RETURNS TIMESTAMPTZ
LANGUAGE sql STABLE AS $$
  SELECT now() + make_interval(secs => offset_seconds) FROM system_clock WHERE id = 1
$$;

-- ---------------------------------------------------------------------
-- 1. People
-- ---------------------------------------------------------------------
CREATE TABLE admin_users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE cros (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT NOT NULL,
  email      TEXT NOT NULL,
  phone      TEXT,
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE parents (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT NOT NULL,
  phone      TEXT NOT NULL,              -- E.164, e.g. +919876543210
  email      TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- 2. Students  (4 independent dimensions: stage / automation / attention
--    / notification status. Never mixed in one column.)
-- ---------------------------------------------------------------------
CREATE TABLE students (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name               TEXT NOT NULL,
  phone              TEXT,                         -- optional student number
  parent_id          UUID NOT NULL REFERENCES parents(id),
  cro_id             UUID NOT NULL REFERENCES cros(id),

  -- Dimension 1: onboarding stage
  status             TEXT NOT NULL DEFAULT 'PARENT_FORM_PENDING'
                     CHECK (status IN ('PARENT_FORM_PENDING','APP_INSTALL_PENDING',
                                       'APP_INSTALLED','QUESTIONS_IN_PROGRESS',
                                       'ONBOARDED','ACTIVE')),
  status_changed_at  TIMESTAMPTZ NOT NULL DEFAULT virtual_now(),  -- "stuck for how long"

  -- Dimension 2: automation
  automation_paused  BOOLEAN NOT NULL DEFAULT FALSE,

  -- Dimension 3: attention
  needs_attention    BOOLEAN NOT NULL DEFAULT FALSE,
  attention_reason   TEXT CHECK (attention_reason IN
                       ('REMINDERS_EXHAUSTED','DELIVERY_FAILED','INVALID_CONTACT','STUCK')),
  attention_since    TIMESTAMPTZ,

  -- Entry trigger (idempotency): 'payment:<gateway_event_id>' or 'trial:<idempotency_key>'
  trigger_type       TEXT NOT NULL CHECK (trigger_type IN ('PAYMENT','TRIAL')),
  trigger_key        TEXT NOT NULL UNIQUE,

  -- Activation milestones
  form_submitted_at  TIMESTAMPTZ,
  first_launch_at    TIMESTAMPTZ,                  -- "installed" signal
  first_login_at     TIMESTAMPTZ,                  -- authoritative activation
  onboarded_at       TIMESTAMPTZ,
  last_activity_at   TIMESTAMPTZ,                  -- Stage 6

  created_at         TIMESTAMPTZ NOT NULL DEFAULT virtual_now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT virtual_now(),

  CONSTRAINT attention_consistent CHECK (needs_attention = (attention_reason IS NOT NULL))
);
CREATE INDEX idx_students_status        ON students(status, status_changed_at);
CREATE INDEX idx_students_attention     ON students(needs_attention) WHERE needs_attention;

-- Raw payment webhook log. UNIQUE(provider, event_id) kills duplicate webhooks.
CREATE TABLE payment_events (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider     TEXT NOT NULL,                      -- 'razorpay'
  event_id     TEXT NOT NULL,
  payload      JSONB NOT NULL,
  signature_ok BOOLEAN NOT NULL,
  student_id   UUID REFERENCES students(id),
  received_at  TIMESTAMPTZ NOT NULL DEFAULT virtual_now(),
  UNIQUE (provider, event_id)
);

-- Every state change goes here, in the SAME transaction as students.status update.
CREATE TABLE onboarding_events (
  id          BIGSERIAL PRIMARY KEY,
  student_id  UUID NOT NULL REFERENCES students(id),
  event_type  TEXT NOT NULL,       -- PAYMENT_SUCCEEDED, TRIAL_GRANTED, FORM_SUBMITTED, APP_LAUNCHED, FIRST_LOGIN, QUESTIONS_COMPLETED, MONITORING_STARTED, PAUSED, RESUMED, MANUAL_RESEND, ...
  from_status TEXT,
  to_status   TEXT,
  actor       TEXT NOT NULL DEFAULT 'system',      -- system | admin:<id> | parent | student
  metadata    JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT virtual_now()
);
CREATE INDEX idx_events_student ON onboarding_events(student_id, created_at);

-- ---------------------------------------------------------------------
-- 3. Secure parent onboarding links (only hash stored, single use, expiring)
-- ---------------------------------------------------------------------
CREATE TABLE onboarding_tokens (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id  UUID NOT NULL REFERENCES students(id),
  token_hash  TEXT NOT NULL UNIQUE,                -- sha256 of 32-byte random token
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  revoked_at  TIMESTAMPTZ,                         -- set when resend issues a new token
  created_at  TIMESTAMPTZ NOT NULL DEFAULT virtual_now()
);
-- At most one live token per student
CREATE UNIQUE INDEX uq_one_live_token ON onboarding_tokens(student_id)
  WHERE used_at IS NULL AND revoked_at IS NULL;

CREATE TABLE parent_form_submissions (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id   UUID NOT NULL UNIQUE REFERENCES students(id),  -- one submission per student
  token_id     UUID NOT NULL REFERENCES onboarding_tokens(id),
  student_phone TEXT,
  data         JSONB NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT virtual_now()
);

-- ---------------------------------------------------------------------
-- 4. Config (editable from admin panel, no deploy)
-- ---------------------------------------------------------------------
CREATE TABLE automation_configs (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_by UUID REFERENCES admin_users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE admin_audit (
  id       BIGSERIAL PRIMARY KEY,
  admin_id UUID NOT NULL REFERENCES admin_users(id),
  action   TEXT NOT NULL,
  target   TEXT NOT NULL,
  before   JSONB,
  after    JSONB,
  at       TIMESTAMPTZ NOT NULL DEFAULT virtual_now()
);
CREATE INDEX idx_admin_audit_at ON admin_audit(at DESC, id DESC);


CREATE TABLE message_templates (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key        TEXT NOT NULL,           -- PARENT_FORM_LINK, PARENT_FORM_REMINDER, CRO_NEW_STUDENT, APP_LINK, APP_REMINDER, CRO_ESCALATION, ...
  channel    TEXT NOT NULL CHECK (channel IN ('SMS','WHATSAPP','EMAIL')),
  subject    TEXT,                    -- email only
  body       TEXT NOT NULL,           -- supports {{student_name}}, {{link}}, {{reminder_no}}
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (key, channel)
);

-- ---------------------------------------------------------------------
-- 5. Durable job queue (restart-safe; claimed with FOR UPDATE SKIP LOCKED)
--    Claim query:
--      UPDATE scheduled_jobs SET status='PROCESSING', locked_until=virtual_now()+interval '2 min',
--             locked_by=$1, attempts=attempts+1
--      WHERE id IN (SELECT id FROM scheduled_jobs
--                   WHERE (status='PENDING' AND run_at<=virtual_now())
--                      OR (status='PROCESSING' AND locked_until<virtual_now())   -- crashed worker
--                   ORDER BY run_at LIMIT 20 FOR UPDATE SKIP LOCKED)
--      RETURNING *;
-- ---------------------------------------------------------------------
CREATE TABLE scheduled_jobs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id    UUID NOT NULL REFERENCES students(id),
  job_type      TEXT NOT NULL CHECK (job_type IN
                  ('PARENT_FORM_REMINDER','APP_INSTALL_REMINDER','CRO_ESCALATION',
                   'STUDY_LOG_NUDGE','SESSION_NOTIFY','INACTIVITY_CHECK','STUCK_CHECK')),
  sequence_no   INT NOT NULL DEFAULT 1,             -- reminder #
  run_at        TIMESTAMPTZ NOT NULL,               -- ALREADY pushed past quiet hours when created
  original_due_at TIMESTAMPTZ NOT NULL,             -- before quiet-hours shift (audit)
  status        TEXT NOT NULL DEFAULT 'PENDING'
                CHECK (status IN ('PENDING','PROCESSING','DONE','CANCELLED','FAILED')),
  attempts      INT NOT NULL DEFAULT 0,
  max_attempts  INT NOT NULL DEFAULT 5,
  locked_until  TIMESTAMPTZ,
  locked_by     TEXT,
  payload       JSONB NOT NULL DEFAULT '{}',
  last_error    TEXT,
  dedupe_key    TEXT NOT NULL UNIQUE,               -- e.g. 'PARENT_FORM_REMINDER:<student>:<seq>'
  created_at    TIMESTAMPTZ NOT NULL DEFAULT virtual_now(),
  completed_at  TIMESTAMPTZ
);
CREATE INDEX idx_jobs_due ON scheduled_jobs(run_at) WHERE status IN ('PENDING','PROCESSING');
CREATE INDEX idx_jobs_student ON scheduled_jobs(student_id, status);

-- ---------------------------------------------------------------------
-- 6. Notifications (outbox + history). dedupe_key prevents duplicate sends
--    even after crash/retry of the same job.
-- ---------------------------------------------------------------------
CREATE TABLE notifications (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id          UUID NOT NULL REFERENCES students(id),
  job_id              UUID REFERENCES scheduled_jobs(id),
  recipient_role      TEXT NOT NULL CHECK (recipient_role IN ('PARENT','STUDENT','CRO')),
  channel             TEXT NOT NULL CHECK (channel IN ('SMS','WHATSAPP','EMAIL')),
  recipient           TEXT NOT NULL,                -- phone or email
  template_key        TEXT NOT NULL,
  subject             TEXT,
  body                TEXT NOT NULL,                -- rendered message (shown in outbox view)
  vars                JSONB NOT NULL DEFAULT '{}',   -- template variables, so a fallback channel can re-render
  status              TEXT NOT NULL DEFAULT 'PENDING'
                      CHECK (status IN ('PENDING','SENT','DELIVERED','FAILED','BOUNCED','INVALID_NUMBER','CANCELLED')),
  attempts            INT NOT NULL DEFAULT 0,
  max_attempts        INT NOT NULL DEFAULT 3,
  next_attempt_at     TIMESTAMPTZ,
  fallback_of         UUID REFERENCES notifications(id),   -- set when this is a fallback channel send
  provider_message_id TEXT,
  error_code          TEXT,
  error_message       TEXT,
  dedupe_key          TEXT NOT NULL UNIQUE,         -- '<student>:<template>:<seq>:<role>:<channel>'
  created_at          TIMESTAMPTZ NOT NULL DEFAULT virtual_now(),
  sent_at             TIMESTAMPTZ,
  delivered_at        TIMESTAMPTZ,
  failed_at           TIMESTAMPTZ
);
CREATE INDEX idx_notif_student ON notifications(student_id, created_at DESC);
CREATE INDEX idx_notif_failed  ON notifications(status) WHERE status IN ('FAILED','BOUNCED','INVALID_NUMBER');
CREATE INDEX idx_notif_retry   ON notifications(next_attempt_at) WHERE status = 'PENDING';

-- ---------------------------------------------------------------------
-- 7. Stage 5: adaptive questions (editable branching rules, rule-based)
-- ---------------------------------------------------------------------
CREATE TABLE questions (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key          TEXT NOT NULL UNIQUE,                -- 'preparing_for_exam'
  text         TEXT NOT NULL,
  answer_type  TEXT NOT NULL CHECK (answer_type IN ('SINGLE_CHOICE','MULTI_CHOICE','TEXT','NUMBER','BOOLEAN')),
  options      JSONB NOT NULL DEFAULT '[]',         -- [{"value":"yes","label":"Yes"}]
  is_start     BOOLEAN NOT NULL DEFAULT FALSE,
  priority     INT NOT NULL DEFAULT 100,
  -- Show only if conditions hold on previous answers (facts).
  -- {"all":[{"fact":"exam_prep","op":"eq","value":true}]}
  show_if      JSONB NOT NULL DEFAULT '{}',
  -- Facts set by each answer: {"yes":{"exam_prep":true},"no":{"exam_prep":false}}
  sets_facts   JSONB NOT NULL DEFAULT '{}',
  -- Ordered branching: [{"when":{...},"next":"exam_name"},{"default":"career_goal"}]
  next_rules   JSONB NOT NULL DEFAULT '[]',
  content_blocks JSONB NOT NULL DEFAULT '[]'::jsonb,
  active       BOOLEAN NOT NULL DEFAULT TRUE,
  version      INT NOT NULL DEFAULT 1,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE student_answers (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  answer_order BIGSERIAL NOT NULL UNIQUE,
  student_id   UUID NOT NULL REFERENCES students(id),
  question_id  UUID NOT NULL REFERENCES questions(id),
  answer       JSONB NOT NULL,
  facts_set    JSONB NOT NULL DEFAULT '{}',
  answered_at  TIMESTAMPTZ NOT NULL DEFAULT virtual_now(),
  UNIQUE (student_id, question_id)                  -- idempotent answer submit
);

-- ---------------------------------------------------------------------
-- 8. Stage 6: engagement signals
-- ---------------------------------------------------------------------
CREATE TABLE activity_logs (
  id          BIGSERIAL PRIMARY KEY,
  student_id  UUID NOT NULL REFERENCES students(id),
  kind        TEXT NOT NULL,    -- STUDY_LOG, CLASS_ATTENDED, CLASS_MISSED, MENTOR_SESSION_MISSED, APP_OPEN
  event_id    TEXT,
  log_date    DATE,
  metadata    JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT virtual_now()
);
CREATE INDEX idx_activity_student ON activity_logs(student_id, kind, created_at DESC);
-- One study log per student per local calendar day; retries cannot create duplicates.
CREATE UNIQUE INDEX uq_activity_study_log_per_day ON activity_logs(student_id, log_date)
  WHERE kind = 'STUDY_LOG';
CREATE UNIQUE INDEX uq_activity_event_id ON activity_logs(student_id, event_id)
  WHERE event_id IS NOT NULL;

-- ---------------------------------------------------------------------
-- 9. Needs-attention view for admin panel (derived, never stored twice)
-- ---------------------------------------------------------------------
CREATE VIEW v_needs_attention AS
SELECT s.id AS student_id, s.name, s.status, s.status_changed_at,
       'STUDENT_FLAG'::text AS source, s.attention_reason AS reason, NULL::uuid AS notification_id
FROM students s WHERE s.needs_attention
UNION ALL
SELECT n.student_id, s.name, s.status, s.status_changed_at,
       'NOTIFICATION'::text, n.status, n.id
FROM notifications n JOIN students s ON s.id = n.student_id
WHERE n.status IN ('FAILED','BOUNCED','INVALID_NUMBER');

