CREATE TABLE group_questionnaires (
  request_id bigint PRIMARY KEY REFERENCES requests(id) ON DELETE CASCADE,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text UNIQUE NOT NULL,
  intent text NOT NULL CHECK (intent IN ('join','open')),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days',
  submitted_at timestamptz,
  answers jsonb,
  CHECK ((submitted_at IS NULL) = (answers IS NULL))
);
