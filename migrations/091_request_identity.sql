-- Общий поиск для ручного ввода, форм и импорта. В истории ничего не перепривязываем.
-- Подтверждённые псевдонимы одного пользователя дают одну карточку.
CREATE FUNCTION request_identity_matches(p_fio text, p_phones text[])
RETURNS TABLE(ref text, fio text, phone text, age text, place text, phone_match boolean, name_match boolean)
LANGUAGE sql STABLE AS $$
  WITH input AS (
    SELECT person_name_key(p_fio) AS name_key,
      ARRAY(SELECT DISTINCT person_phone_key(x) FROM unnest(p_phones) x WHERE person_phone_key(x) IS NOT NULL) AS numbers
  ), cards AS (
    SELECT 'u' || u.id AS ref, u.full_name, u.phone, u.age, u.location AS place, u.phone AS contact
    FROM users u WHERE NOT EXISTS (SELECT 1 FROM event_user_aliases a WHERE a.alias_user_id = u.id)
    UNION ALL
    SELECT 'u' || u.id, u.full_name, u.phone, u.age, u.location, alias.phone
    FROM event_user_aliases a JOIN users alias ON alias.id = a.alias_user_id JOIN users u ON u.id = a.canonical_user_id
    UNION ALL
    SELECT 'p' || p.id, p.full_name, p.phone, p.age, p.place, p.phone FROM persons p WHERE p.archived_at IS NULL
  ), found AS (
    SELECT c.*, coalesce(person_phone_key(c.contact) = ANY(i.numbers),false) AS by_phone,
      coalesce(person_name_key(c.full_name) = i.name_key,false) AS exact_name
    FROM cards c CROSS JOIN input i
  )
  SELECT ref, full_name, phone, age, place, bool_or(by_phone), exact_name
  FROM found
  WHERE by_phone OR exact_name OR same_person_name(full_name, p_fio)
  GROUP BY ref, full_name, phone, age, place, exact_name
$$;

-- Импорт проходит мимо формы. Не склеиваем родственников по общему номеру.
CREATE OR REPLACE FUNCTION request_link_person(p_request bigint) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  r requests;
  matched text;
  v_user bigint;
  v_person bigint;
BEGIN
  SELECT * INTO r FROM requests WHERE id = p_request FOR UPDATE;
  IF NOT FOUND OR r.user_id IS NOT NULL OR r.person_id IS NOT NULL THEN RETURN false; END IF;
  SELECT CASE WHEN count(*) = 1 AND bool_and(name_match) THEN min(ref) END INTO matched
    FROM request_identity_matches(r.fio, coalesce(r.phones, '{}') || ARRAY[r.phone]) WHERE phone_match;
  IF matched LIKE 'u%' THEN
    v_user := substr(matched,2)::bigint;
  ELSIF matched LIKE 'p%' THEN
    v_person := substr(matched,2)::bigint;
  ELSE
    IF r.archived_at IS NOT NULL THEN RETURN false; END IF;
    INSERT INTO persons (full_name, phone, created_by)
    VALUES (coalesce(nullif(btrim(r.fio), ''), 'Без имени'), coalesce(r.phones[1], r.phone), 'заявка')
    RETURNING id INTO v_person;
  END IF;
  UPDATE requests SET user_id = v_user, person_id = v_person WHERE id = p_request;
  PERFORM request_fill_person(p_request);
  RETURN true;
END
$$;
