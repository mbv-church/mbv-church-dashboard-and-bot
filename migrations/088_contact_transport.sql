-- В анкете остаётся исходный ответ, в карточке — актуальный способ передвижения.
ALTER TABLE users ADD COLUMN transport text CHECK (transport IN ('walk','transit','car'));
UPDATE users t SET transport = latest.transport
FROM (
  SELECT DISTINCT ON (q.user_id) q.user_id, q.transport
  FROM group_questionnaires q JOIN requests r ON r.id = q.request_id AND r.user_id = q.user_id
  WHERE q.submitted_at IS NOT NULL AND q.transport IS NOT NULL
  ORDER BY q.user_id, q.submitted_at DESC, q.request_id DESC
) latest WHERE latest.user_id = t.id;

ALTER TABLE persons ADD COLUMN transport text CHECK (transport IN ('walk','transit','car'));
UPDATE persons t SET transport = latest.transport
FROM (
  SELECT DISTINCT ON (q.person_id) q.person_id, q.transport
  FROM group_questionnaires q JOIN requests r ON r.id = q.request_id AND r.person_id = q.person_id
  WHERE q.submitted_at IS NOT NULL AND q.transport IS NOT NULL
  ORDER BY q.person_id, q.submitted_at DESC, q.request_id DESC
) latest WHERE latest.person_id = t.id;

-- При объединении сохраняем заполненные анкеты и приоритет данных регистрации (071).
CREATE OR REPLACE FUNCTION merge_card_into_user(p_person bigint, p_user bigint) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE users x SET
    transport = coalesce(x.transport, p.transport),
    age = coalesce(x.age, p.age), location = coalesce(x.location, p.place),
    address_raw = coalesce(x.address_raw, p.address), schedule_raw = coalesce(x.schedule_raw, p.schedule),
    hobby = coalesce(x.hobby, p.hobby), profession = coalesce(x.profession, p.profession),
    family_status = coalesce(x.family_status, p.family_status), family_kind = coalesce(x.family_kind, p.family_kind),
    admin_comment = coalesce(x.admin_comment, p.note)
    FROM persons p WHERE x.id = p_user AND p.id = p_person;

  UPDATE group_questionnaires q SET user_id = p_user, person_id = NULL
   FROM requests r WHERE r.id = q.request_id AND r.person_id = p_person
    AND q.person_id = p_person AND q.submitted_at IS NOT NULL;
  UPDATE requests SET user_id = p_user, person_id = NULL WHERE person_id = p_person;
  -- Состав: уже состоит в той же группе как регистрация — запись по карточке лишняя.
  UPDATE group_members m SET archived_at = now()
   WHERE m.person_id = p_person AND m.archived_at IS NULL
     AND EXISTS (SELECT 1 FROM group_members x WHERE x.group_id = m.group_id AND x.user_id = p_user AND x.archived_at IS NULL);
  UPDATE group_members SET user_id = p_user, person_id = NULL WHERE person_id = p_person AND archived_at IS NULL;
  UPDATE groups SET leader_user_id = p_user, leader_person_id = NULL WHERE leader_person_id = p_person AND leader_user_id IS NULL;
  UPDATE groups SET co_leader_user_id = p_user, co_leader_person_id = NULL WHERE co_leader_person_id = p_person AND co_leader_user_id IS NULL;
  IF NOT EXISTS (SELECT 1 FROM coordinators WHERE user_id = p_user AND archived_at IS NULL) THEN
    UPDATE coordinators SET user_id = p_user, person_id = NULL WHERE person_id = p_person;
  END IF;
  UPDATE staff SET user_id = p_user, person_id = NULL WHERE person_id = p_person;
  INSERT INTO strange_marks (person_key, note, set_by, set_at)
    SELECT 'u' || p_user, note, set_by, set_at FROM strange_marks WHERE person_key = 'p' || p_person
  ON CONFLICT (person_key) DO NOTHING;
  DELETE FROM strange_marks WHERE person_key = 'p' || p_person;
  INSERT INTO person_genders (person_key, gender, set_by, set_at)
    SELECT 'u' || p_user, gender, set_by, set_at FROM person_genders WHERE person_key = 'p' || p_person
  ON CONFLICT (person_key) DO NOTHING;
  DELETE FROM person_genders WHERE person_key = 'p' || p_person;
  PERFORM person_relatives_move('p' || p_person, 'u' || p_user);
  UPDATE persons SET archived_at = now() WHERE id = p_person;
END
$$;
