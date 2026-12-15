import type { Pool } from 'pg';

interface MyGroup {
  id: number;
  no: number | null;
  leader: string;
  co_leader: string | null;
  role: 'Веду' | 'Соведущий' | 'Посещаю';
  day: string | null;
  time: string | null;
  place: string | null;
}

/** Запрашиваем заново при каждом нажатии. Телефон допускается только из подписанного контакта MAX. */
export async function myGroups(db: Pool, userId: number, verifiedPhone?: string) {
  const { rows } = await db.query<MyGroup>(`
    WITH candidates AS (
      SELECT DISTINCT coalesce(a.canonical_user_id,u.id) AS uid, NULL::bigint AS pid
        FROM users u LEFT JOIN event_user_aliases a ON a.alias_user_id=u.id
        WHERE $2::text IS NOT NULL AND person_phone_key(u.phone)=person_phone_key($2)
          AND regexp_replace(u.phone,'[^0-9]','','g') ~ '^(7|8)?[0-9]{10}$'
      UNION ALL
      SELECT NULL, id FROM persons WHERE $2::text IS NOT NULL AND archived_at IS NULL
        AND person_phone_key(phone)=person_phone_key($2)
        AND regexp_replace(phone,'[^0-9]','','g') ~ '^(7|8)?[0-9]{10}$'
    ), unique_match AS (
      SELECT * FROM candidates WHERE (SELECT count(*) FROM candidates)=1
    ), owners AS (
      SELECT coalesce((SELECT canonical_user_id FROM event_user_aliases WHERE alias_user_id=$1),$1::bigint) AS uid
      UNION SELECT uid FROM unique_match WHERE uid IS NOT NULL
    ), accounts AS (
      SELECT uid FROM owners UNION SELECT alias_user_id FROM event_user_aliases WHERE canonical_user_id IN (SELECT uid FROM owners)
    ), people AS (SELECT pid FROM unique_match WHERE pid IS NOT NULL),
    mine AS (
      SELECT g.*, CASE
        WHEN g.leader_user_id IN (SELECT uid FROM accounts) OR g.leader_person_id IN (SELECT pid FROM people) THEN 'Веду'
        WHEN g.co_leader_user_id IN (SELECT uid FROM accounts) OR g.co_leader_person_id IN (SELECT pid FROM people) THEN 'Соведущий'
        WHEN EXISTS (
          SELECT 1 FROM group_members m LEFT JOIN requests r ON m.request_id=r.id AND r.archived_at IS NULL
          WHERE m.group_id=g.id AND m.archived_at IS NULL AND
            (coalesce(m.user_id,r.user_id) IN (SELECT uid FROM accounts) OR coalesce(m.person_id,r.person_id) IN (SELECT pid FROM people))
        ) THEN 'Посещаю' END AS role
      FROM groups g WHERE g.status='Функционирует' AND g.archived_at IS NULL
    )
    SELECT id::int, no, leader, co_leader, role, day, "time",
      CASE WHEN NOT chamber THEN coalesce(nullif(trim(address),''),nullif(concat_ws(', ',nullif(district,''),nullif(metro,'')),'')) END AS place
      FROM mine WHERE role IS NOT NULL ORDER BY no NULLS LAST,id
  `, [userId, verifiedPhone && /^\+7[0-9]{10}$/.test(verifiedPhone) ? verifiedPhone : null]);
  return rows;
}

export function groupCards(groups: MyGroup[]) {
  return groups.map(g => [
    g.role + ' · Группа №' + (g.no ?? g.id),
    'Ведущий · ' + (g.leader || 'уточните у координатора'),
    g.co_leader ? 'Соведущий · ' + g.co_leader : '',
    'Когда · ' + ([g.day, g.time].filter(Boolean).join(', ') || 'уточните у ведущего'),
    'Где · ' + (g.place || 'уточните у ведущего'),
  ].filter(Boolean).join('\n')).join('\n\n');
}
