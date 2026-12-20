-- Канал материалов хранится отдельно от предпочтений для личной связи.
ALTER TABLE users
  ADD COLUMN material_channel text CHECK (material_channel IN ('max', 'email')),
  ADD COLUMN material_consent_at timestamptz,
  ADD CHECK ((material_channel IS NULL) = (material_consent_at IS NULL));
