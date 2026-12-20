ALTER TABLE group_questionnaires
  ADD COLUMN transport text CHECK (transport IN ('walk','transit','car')),
  ADD COLUMN max_actor bigint REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN fields jsonb;

CREATE TABLE group_web_access (
  token_hash text PRIMARY KEY,
  max_actor bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  intent text NOT NULL CHECK (intent IN ('join','open')),
  phone_key text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 minutes'
);
CREATE INDEX group_web_expiry ON group_web_access(expires_at);
