-- Заявка фиксирует решение о подборе. Участие продолжается до явного выхода,
-- даже если эту заявку вернули в работу. У одного человека может быть несколько групп.
-- Ручной состав сохраняет свои номера и примечания. Ведущие и соведущие здесь не меняются.
ALTER TABLE group_members ADD COLUMN ended_by text, ADD COLUMN end_reason text;

CREATE TABLE group_placements (
  id bigserial PRIMARY KEY,
  group_id bigint NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id bigint REFERENCES users(id) ON DELETE CASCADE,
  person_id bigint REFERENCES persons(id) ON DELETE CASCADE,
  -- Сохраняем номер исходной заявки для истории даже при её удалении из старого интерфейса.
  source_request_id bigint NOT NULL,
  joined_on date,
  created_by text,
  ended_at timestamptz,
  ended_by text,
  end_reason text,
  CHECK (num_nonnulls(user_id,person_id)=1)
);
CREATE UNIQUE INDEX group_placements_active ON group_placements(source_request_id,group_id) WHERE ended_at IS NULL;
CREATE INDEX group_placements_user ON group_placements(user_id,group_id) WHERE user_id IS NOT NULL;
CREATE INDEX group_placements_person ON group_placements(person_id,group_id) WHERE person_id IS NOT NULL;

-- Не назначаем дату задним числом по дате подачи анкеты. Без решения или даты обработки дата остаётся неизвестной.
-- Блокируем конкурентное утверждение на время установки триггера и заполнения архива.
LOCK TABLE requests IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO group_placements (group_id,user_id,person_id,source_request_id,joined_on,created_by)
SELECT r.group_id,r.user_id,r.person_id,r.id,
       (coalesce(a.at,r.handled_at) AT TIME ZONE 'Europe/Moscow')::date, coalesce(a.actor,r.handled_by)
FROM requests r
LEFT JOIN LATERAL (
  SELECT at,actor FROM audit_log
  WHERE entity_type='request' AND entity_id=r.id AND action='request.approve'
    AND after->>'group_id'=r.group_id::text ORDER BY at DESC, id DESC LIMIT 1
) a ON true
WHERE r.type='join_group' AND r.status='Исполнена' AND r.archived_at IS NULL AND r.group_id IS NOT NULL
  AND num_nonnulls(r.user_id,r.person_id)=1;

-- Все пути, в том числе старая форма и импорт, записывают назначение одинаково.
-- Правка комментария, перевод из одной карточки человека в другую и смена ответственного
-- не могут вернуть уже завершённое участие.
CREATE FUNCTION record_group_placement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF num_nonnulls(NEW.user_id,NEW.person_id)<>1 THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND (OLD.user_id,OLD.person_id) IS DISTINCT FROM (NEW.user_id,NEW.person_id) THEN
    UPDATE group_placements SET user_id=NEW.user_id,person_id=NEW.person_id WHERE source_request_id=NEW.id;
  END IF;
  IF NEW.type='join_group' AND NEW.status='Исполнена' AND NEW.group_id IS NOT NULL AND NEW.archived_at IS NULL
     AND (TG_OP='INSERT' OR OLD.type<>'join_group' OR OLD.status<>'Исполнена'
          OR OLD.group_id IS DISTINCT FROM NEW.group_id OR num_nonnulls(OLD.user_id,OLD.person_id)=0)
  THEN
    INSERT INTO group_placements (group_id,user_id,person_id,source_request_id,joined_on,created_by)
    VALUES (NEW.group_id,NEW.user_id,NEW.person_id,NEW.id,(NEW.handled_at AT TIME ZONE 'Europe/Moscow')::date,NEW.handled_by)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER track_group_placement AFTER INSERT OR UPDATE OF status,group_id,user_id,person_id,type ON requests
  FOR EACH ROW EXECUTE FUNCTION record_group_placement();

-- Одна строка на человека в группе, даже если его внесли вручную и утвердили несколько раз.
-- Ключ меняется при выходе и повторном вступлении, чтобы старое окно не завершило новое участие.
CREATE VIEW current_group_members AS
WITH sources AS (
  SELECT m.group_id,coalesce(m.user_id,r.user_id) user_id,coalesce(m.person_id,r.person_id) person_id,
         m.id manual_id,m.joined_on,NULL::bigint placement_id,NULL::bigint placement_request_id,NULL::date placed_on
  FROM group_members m LEFT JOIN requests r ON r.id=m.request_id AND r.archived_at IS NULL
  WHERE m.archived_at IS NULL
  UNION ALL
  SELECT group_id,user_id,person_id,NULL,NULL,id,source_request_id,joined_on FROM group_placements WHERE ended_at IS NULL
)
SELECT s.group_id,s.user_id,s.person_id,coalesce('u'||s.user_id,'p'||s.person_id) person_key,
       max(s.manual_id) manual_id,max(s.joined_on) joined_on,max(placement_id) placement_id,
       (array_agg(placement_request_id ORDER BY placed_on DESC NULLS LAST,placement_id DESC NULLS LAST)
         FILTER (WHERE placement_id IS NOT NULL))[1] placement_request_id,
       max(placed_on) placed_on,
       'm'||coalesce(max(s.manual_id),0)||'p'||coalesce(max(s.placement_id),0) membership_key
FROM sources s JOIN groups g ON g.id=s.group_id AND g.archived_at IS NULL
LEFT JOIN persons p ON p.id=s.person_id AND p.archived_at IS NULL
WHERE s.user_id IS NOT NULL OR p.id IS NOT NULL
GROUP BY s.group_id,s.user_id,s.person_id;

-- Совместный выход для перевода и закрытия группы. Никакие заявки и роли служителей не редактируются.
CREATE FUNCTION end_group_participation(p_group bigint,p_key text,p_reason text,p_actor text,p_expected_key text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE m current_group_members%ROWTYPE;
BEGIN
  PERFORM 1 FROM groups WHERE id=p_group AND archived_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  -- После ожидания конкурентного отказа в MAX или правки карточки перечитываем действующий ключ.
  PERFORM id FROM group_members WHERE group_id=p_group AND archived_at IS NULL
    AND (coalesce('u'||user_id,'p'||person_id)=p_key OR request_id IS NOT NULL) ORDER BY id FOR UPDATE;
  PERFORM id FROM group_placements WHERE group_id=p_group AND ended_at IS NULL
    AND coalesce('u'||user_id,'p'||person_id)=p_key ORDER BY id FOR UPDATE;
  SELECT * INTO m FROM current_group_members WHERE group_id=p_group AND person_key=p_key;
  IF NOT FOUND OR (p_expected_key IS NOT NULL AND p_expected_key<>m.membership_key) THEN RETURN false; END IF;
  UPDATE group_members SET archived_at=now(),ended_by=p_actor,end_reason=p_reason
    WHERE id=m.manual_id AND archived_at IS NULL;
  UPDATE group_placements SET ended_at=now(),ended_by=p_actor,end_reason=p_reason
    WHERE group_id=p_group AND ended_at IS NULL AND (user_id=m.user_id OR person_id=m.person_id);
  INSERT INTO audit_log (actor,service,action,entity_type,entity_id,after,note)
  VALUES (p_actor,'home-groups','group.member.end','group',p_group,jsonb_build_object('personKey',p_key),p_reason);
  RETURN true;
END $$;

-- Помощник читает объединение placements и members. Сохраняем его прежнюю схему и права
-- и не выдаём вторую строку для вручную внесённого человека.
CREATE OR REPLACE VIEW assistant.placements AS
SELECT m.placement_request_id AS request_id, m.user_id,
       coalesce('Участник-' || u.registration_no, 'Заявитель-' || m.placement_request_id) AS person,
       assistant.phone_key(r.phone) AS phone_key,
       m.group_id, 'ДГ-' || lpad(m.group_id::text,4,'0') AS group_code, g.district AS group_district,
       m.placed_on
FROM current_group_members m JOIN groups g ON g.id=m.group_id
LEFT JOIN users u ON u.id=m.user_id
LEFT JOIN requests r ON r.id=m.placement_request_id
WHERE m.manual_id IS NULL;
