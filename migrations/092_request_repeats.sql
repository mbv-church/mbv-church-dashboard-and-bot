-- Повторная анкета относится к существующей задаче, старые ответы остаются в истории.
CREATE TABLE request_repeats (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id bigint NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  program_id uuid REFERENCES event_programs(id) ON DELETE SET NULL,
  previous_snapshot jsonb,
  previous_questionnaire jsonb,
  previous_reason text,
  answers jsonb NOT NULL
);
CREATE INDEX request_repeats_by_request ON request_repeats(request_id, id);
