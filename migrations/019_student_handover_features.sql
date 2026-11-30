CREATE TABLE student_profiles (
  email text PRIMARY KEY REFERENCES student_accounts(email),
  name text NOT NULL DEFAULT '',
  nickname text NOT NULL DEFAULT '',
  country text NOT NULL DEFAULT 'IN',
  exam_date date,
  show_real_name boolean NOT NULL DEFAULT false,
  marketing_opt_in boolean NOT NULL DEFAULT false,
  checklist jsonb NOT NULL DEFAULT '[]'::jsonb,
  referral_code text UNIQUE,
  referred_by text REFERENCES student_accounts(email),
  plan_id text NOT NULL DEFAULT 'free',
  plan_expires_at timestamptz
);

ALTER TABLE student_sessions ADD COLUMN device_id uuid;
ALTER TABLE student_sessions ADD COLUMN device_label text NOT NULL DEFAULT 'Browser';
ALTER TABLE student_sessions ADD COLUMN last_seen timestamptz NOT NULL DEFAULT now();
UPDATE student_sessions SET device_id=md5(token)::uuid WHERE device_id IS NULL;
CREATE INDEX student_sessions_device_idx ON student_sessions (email,device_id);

CREATE TABLE student_verification_challenges (
  email text PRIMARY KEY,
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0
);

CREATE TABLE student_tutor_usage (
  owner_email text NOT NULL REFERENCES student_accounts(email),
  usage_date date NOT NULL,
  questions integer NOT NULL CHECK (questions > 0),
  PRIMARY KEY (owner_email, usage_date)
);

CREATE TABLE student_recall_progress (
  owner_email text NOT NULL REFERENCES student_accounts(email),
  source text NOT NULL,
  question_id text NOT NULL,
  selected integer CHECK (selected BETWEEN 0 AND 4),
  is_correct boolean,
  attempts integer NOT NULL DEFAULT 0,
  review_box integer NOT NULL DEFAULT 0,
  due_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  PRIMARY KEY (owner_email, source, question_id)
);

CREATE TABLE student_goal_events (
  owner_email text NOT NULL REFERENCES student_accounts(email),
  event_date date NOT NULL,
  source text NOT NULL,
  event_id text NOT NULL,
  total integer NOT NULL CHECK (total > 0),
  PRIMARY KEY (owner_email, event_date, source, event_id)
);

CREATE TABLE student_notification_reads (
  owner_email text NOT NULL REFERENCES student_accounts(email),
  notification_id uuid NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  PRIMARY KEY (owner_email, notification_id)
);

CREATE TABLE public_study_leads (
  id uuid PRIMARY KEY,
  contact text NOT NULL,
  channel text NOT NULL,
  source text NOT NULL,
  consent boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(contact, channel, source)
);

CREATE TABLE grand_mock_events (
  event_date date PRIMARY KEY,
  questions jsonb NOT NULL
);

CREATE TABLE grand_mock_entries (
  event_date date NOT NULL REFERENCES grand_mock_events(event_date),
  owner_email text NOT NULL REFERENCES student_accounts(email),
  attempt_id uuid NOT NULL REFERENCES custom_attempts(id),
  PRIMARY KEY (event_date, owner_email),
  UNIQUE(attempt_id)
);
