-- Имена сохраняются для старых клиентов и выгрузок. Не выбираем одного из тёзок.
CREATE FUNCTION unique_active_coordinator(label text) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN count(*) = 1 THEN min(id) END FROM coordinators
  WHERE archived_at IS NULL AND nullif(btrim(label), '') IS NOT NULL
    AND lower(btrim(name)) = lower(btrim(label))
$$;

ALTER TABLE requests ADD COLUMN responsible_id bigint REFERENCES coordinators(id);
CREATE INDEX requests_responsible_id_idx ON requests(responsible_id);
UPDATE requests SET responsible_id = unique_active_coordinator(responsible) WHERE responsible IS NOT NULL;

CREATE FUNCTION link_requests_coordinator() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.responsible_id IS NOT DISTINCT FROM OLD.responsible_id
      AND NEW.responsible IS NOT DISTINCT FROM OLD.responsible THEN RETURN NEW; END IF;
  IF NEW.responsible_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.responsible_id IS DISTINCT FROM OLD.responsible_id) THEN
    SELECT name INTO STRICT NEW.responsible FROM coordinators WHERE id = NEW.responsible_id AND archived_at IS NULL;
  ELSIF NEW.responsible_id IS NOT NULL AND EXISTS (
    SELECT FROM coordinators WHERE id = NEW.responsible_id AND name = NEW.responsible
  ) THEN
    -- Изменилось только отображаемое имя уже связанного координатора.
    RETURN NEW;
  ELSE
    NEW.responsible_id := unique_active_coordinator(NEW.responsible);
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER link_requests_coordinator BEFORE INSERT OR UPDATE OF responsible, responsible_id ON requests
FOR EACH ROW EXECUTE FUNCTION link_requests_coordinator();

ALTER TABLE groups ADD COLUMN coordinator_id bigint REFERENCES coordinators(id);
CREATE INDEX groups_coordinator_id_idx ON groups(coordinator_id);
UPDATE groups SET coordinator_id = unique_active_coordinator(coordinator) WHERE coordinator IS NOT NULL;

CREATE FUNCTION link_groups_coordinator() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.coordinator_id IS NOT DISTINCT FROM OLD.coordinator_id
      AND NEW.coordinator IS NOT DISTINCT FROM OLD.coordinator THEN RETURN NEW; END IF;
  IF NEW.coordinator_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.coordinator_id IS DISTINCT FROM OLD.coordinator_id) THEN
    SELECT name INTO STRICT NEW.coordinator FROM coordinators WHERE id = NEW.coordinator_id AND archived_at IS NULL;
  ELSIF NEW.coordinator_id IS NOT NULL AND EXISTS (
    SELECT FROM coordinators WHERE id = NEW.coordinator_id AND name = NEW.coordinator
  ) THEN
    -- Изменилось только отображаемое имя уже связанного координатора.
    RETURN NEW;
  ELSE
    NEW.coordinator_id := unique_active_coordinator(NEW.coordinator);
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER link_groups_coordinator BEFORE INSERT OR UPDATE OF coordinator, coordinator_id ON groups
FOR EACH ROW EXECUTE FUNCTION link_groups_coordinator();

CREATE FUNCTION propagate_coordinator_label() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE requests SET responsible = NEW.name WHERE responsible_id = NEW.id;
  UPDATE groups SET coordinator = NEW.name WHERE coordinator_id = NEW.id;
  RETURN NEW;
END
$$;
CREATE TRIGGER propagate_coordinator_label AFTER UPDATE OF name ON coordinators
FOR EACH ROW WHEN (NEW.name IS DISTINCT FROM OLD.name) EXECUTE FUNCTION propagate_coordinator_label();

CREATE OR REPLACE FUNCTION coordinator_follow_name(p_coordinator bigint, p_name text) RETURNS void LANGUAGE sql AS $$
  UPDATE coordinators SET name = btrim(p_name), source = CASE WHEN source = 'таблица' THEN 'ui' ELSE source END
   WHERE id = p_coordinator AND archived_at IS NULL AND nullif(btrim(p_name), '') IS NOT NULL AND name <> btrim(p_name)
$$;
