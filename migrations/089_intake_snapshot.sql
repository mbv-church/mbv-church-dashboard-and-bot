-- Ответ конкретной заявки, в том числе вне кампании и при повторной подаче.
ALTER TABLE requests ADD COLUMN intake_snapshot jsonb;
