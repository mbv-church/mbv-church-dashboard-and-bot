import type { Pool } from 'pg';

/** Учитываем все подтверждённые аккаунты человека и роли в действующих группах. */
export async function campaignGroupMembership(db: Pool, userId: number) {
  const { rows } = await db.query<{ id: number; role: 'leader' | 'member' }>(
    `WITH canonical AS (
       SELECT coalesce((SELECT canonical_user_id FROM event_user_aliases WHERE alias_user_id=$1), $1::bigint) AS id
     ), accounts AS (
       SELECT id FROM canonical
       UNION SELECT alias_user_id FROM event_user_aliases WHERE canonical_user_id IN (SELECT id FROM canonical)
     ), active AS (
       SELECT * FROM groups WHERE status='Функционирует' AND archived_at IS NULL
     )
     SELECT id::int, 'leader' AS role FROM active
       WHERE leader_user_id IN (SELECT id FROM accounts) OR co_leader_user_id IN (SELECT id FROM accounts)
     UNION
     SELECT g.id::int, 'member' FROM active g JOIN current_group_members m ON m.group_id=g.id
       WHERE m.user_id IN (SELECT id FROM accounts)
     ORDER BY role,id`, [userId],
  );
  return rows;
}
