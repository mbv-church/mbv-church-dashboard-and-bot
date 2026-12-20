import type { Pool, PoolClient } from 'pg';
import type { EventAudience, EventMessage, EventRecipient } from './message-contracts.js';

export const PERSON_REF = /^[up][1-9]\d{0,14}$/;
export const EMAIL = /^[^\s@<>(),;:"\\]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i;

export async function resolveAudience(db: Pool | PoolClient, message: EventMessage): Promise<EventRecipient[]> {
  const { audience } = message;
  const { rows } = await db.query<EventRecipient>(
    `WITH identities AS (
       SELECT 'u' || alias_user_id AS alias, 'u' || canonical_user_id AS canonical FROM event_user_aliases
     ), active_groups AS (
       SELECT * FROM groups WHERE archived_at IS NULL AND status = 'Функционирует'
     ), raw_membership AS (
       SELECT id AS group_id, coalesce('u' || leader_user_id, 'p' || leader_person_id) AS ref, 'leaders' AS role FROM active_groups
       UNION SELECT id, coalesce('u' || co_leader_user_id, 'p' || co_leader_person_id), 'leaders' FROM active_groups
       UNION SELECT g.id, coalesce('u' || m.user_id, 'p' || m.person_id), 'participants'
         FROM group_members m JOIN active_groups g ON g.id = m.group_id WHERE m.archived_at IS NULL
       UNION SELECT g.id, coalesce('u' || c.user_id, 'p' || c.person_id), 'coordinators'
         FROM active_groups g JOIN coordinators c ON c.name = g.coordinator AND c.archived_at IS NULL
     ), membership AS (
       SELECT m.group_id, coalesce(i.canonical,m.ref) AS ref, m.role FROM raw_membership m LEFT JOIN identities i ON i.alias = m.ref
     ), registrations AS (
       SELECT person_ref FROM event_registrations WHERE program_id = $1
     ), categorized AS (
       SELECT ref FROM membership WHERE role = ANY($2) AND ref IS NOT NULL
       UNION SELECT person_ref FROM registrations WHERE 'participants' = ANY($2)
       UNION SELECT coalesce(i.canonical,'u' || c.user_id, 'p' || c.person_id) FROM coordinators c
       LEFT JOIN identities i ON i.alias = 'u' || c.user_id
       JOIN coordinator_roles cr ON cr.coordinator_id = c.id JOIN team_roles t ON t.id = cr.role_id
       WHERE c.archived_at IS NULL AND (c.user_id IS NOT NULL OR c.person_id IS NOT NULL)
         AND ((t.kind IN ('distributor', 'senior_distributor') AND 'distributors' = ANY($2))
           OR (t.kind IN ('coordinator', 'senior') AND 'coordinators' = ANY($2)))
     ), narrowed AS (
       SELECT ref FROM categorized WHERE ($3 = 'campaign' AND ref IN (SELECT person_ref FROM registrations)
          OR $3 = 'groups' AND ref IN (SELECT ref FROM membership))
          AND (cardinality($4::bigint[]) = 0 OR ref IN (SELECT ref FROM membership WHERE group_id = ANY($4)))
     ), refs AS (
       SELECT ref FROM narrowed UNION SELECT coalesce(i.canonical, manual.ref)
       FROM unnest($5::text[]) manual(ref) LEFT JOIN identities i ON i.alias = manual.ref
     ), excluded AS (
       SELECT coalesce(i.canonical, manual.ref) AS ref FROM unnest($6::text[]) manual(ref)
       LEFT JOIN identities i ON i.alias = manual.ref
     )
     SELECT refs.ref AS "personRef", coalesce(u.full_name, p.full_name, refs.ref) AS name,
       CASE WHEN refs.ref IN (SELECT ref FROM excluded) THEN NULL
         WHEN u.material_channel IS NOT NULL AND u.material_channel <> $7 THEN NULL
         WHEN $7 = 'max' AND max_account.blocked_at IS NULL AND max_account.chat_id <> '' THEN max_account.platform_user_id
         WHEN $7 = 'email' AND (u.material_channel = 'email' OR max_account.platform_user_id IS NULL) AND em.disabled_at IS NULL THEN em.email
       END AS address,
       CASE WHEN refs.ref IN (SELECT ref FROM excluded) THEN 'Исключён вручную'
         WHEN u.id IS NULL AND p.id IS NULL THEN 'Карточка недоступна'
         WHEN u.material_channel = 'email' AND $7 = 'max' THEN 'Выбрана электронная почта'
         WHEN u.material_channel = 'max' AND $7 = 'email' THEN 'Выбран MAX'
         WHEN $7 = 'max' AND max_account.blocked_at IS NOT NULL THEN 'Бот заблокирован'
         WHEN $7 = 'max' AND (max_account.platform_user_id IS NULL OR max_account.chat_id = '') THEN 'Нет диалога MAX'
         WHEN $7 = 'email' AND u.material_channel IS NULL AND max_account.platform_user_id IS NOT NULL THEN 'Есть учётная запись MAX'
         WHEN $7 = 'email' AND em.disabled_at IS NOT NULL THEN 'Письма отключены'
         WHEN $7 = 'email' AND em.email IS NULL THEN 'Нет разрешённого адреса'
       END AS reason,
       NOT EXISTS (SELECT 1 FROM narrowed n WHERE n.ref = refs.ref) AS "manuallyAdded"
       FROM refs LEFT JOIN users u ON refs.ref = 'u' || u.id
       LEFT JOIN persons p ON refs.ref = 'p' || p.id AND p.archived_at IS NULL
       LEFT JOIN event_person_emails em ON em.person_ref = refs.ref
       LEFT JOIN LATERAL (
         SELECT a.platform_user_id,a.blocked_at,a.chat_id FROM users a
         WHERE a.platform = 'max' AND a.platform_user_id ~ '^[0-9]+$'
           AND (a.id = u.id OR a.id IN (SELECT alias_user_id FROM event_user_aliases WHERE canonical_user_id = u.id))
         ORDER BY (a.blocked_at IS NULL AND a.chat_id <> '') DESC, a.id LIMIT 1
       ) max_account ON true
       ORDER BY name, refs.ref`,
    [message.programId, audience.roles, audience.scope, audience.groups, audience.include, audience.exclude, message.channel],
  );
  for (const recipient of rows) {
    if (message.channel === 'email' && recipient.address && !EMAIL.test(recipient.address)) {
      recipient.address = null;
      recipient.reason = 'Неверный адрес';
    }
  }
  return rows;
}

export function audienceError(channel: string, audience: EventAudience, recipients: EventRecipient[]): string | null {
  if (channel === 'email' && (audience.scope !== 'manual' || !audience.include.length)) return 'Для письма выберите людей вручную.';
  if (channel === 'email' && recipients.some((recipient) => recipient.reason && recipient.reason !== 'Исключён вручную')) {
    return 'Исправьте контакты или явно исключите людей, которым нельзя отправить письмо.';
  }
  return null;
}
