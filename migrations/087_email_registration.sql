ALTER TABLE group_questionnaires ALTER COLUMN user_id DROP NOT NULL,
  ADD COLUMN person_id bigint REFERENCES persons(id) ON DELETE CASCADE,
  ADD COLUMN email_verified_at timestamptz,
  ADD COLUMN consent_at timestamptz,
  ADD CONSTRAINT questionnaire_owner CHECK (num_nonnulls(user_id,person_id)=1);

CREATE TABLE group_email_access (
  token_hash text PRIMARY KEY,
  staff_id bigint NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  session_version int NOT NULL,
  owner_ref text NOT NULL,
  intent text NOT NULL CHECK (intent IN ('join','open')),
  email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 minutes',
  used_at timestamptz
);
CREATE INDEX group_email_recent ON group_email_access(staff_id,created_at);
