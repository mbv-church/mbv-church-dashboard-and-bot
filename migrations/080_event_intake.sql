ALTER TABLE users ADD COLUMN intake_at timestamptz;

ALTER TABLE requests ADD COLUMN intake_intent text
  CHECK (intake_intent IN ('join', 'home', 'lead', 'open'));

CREATE TABLE event_intake_receipts (
  scope text NOT NULL,
  submission_key text NOT NULL,
  fingerprint text NOT NULL,
  result jsonb NOT NULL,
  PRIMARY KEY (scope, submission_key)
);
