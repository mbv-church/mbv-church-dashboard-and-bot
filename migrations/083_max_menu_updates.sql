CREATE TABLE max_menu_sessions (
  user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data jsonb NOT NULL
);

CREATE TABLE max_menu_updates (
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_key text NOT NULL,
  PRIMARY KEY (user_id, event_key)
);

