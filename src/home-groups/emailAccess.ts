import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Mailer } from '../platform/mail/mailer.js';
import { eventTransaction } from './events/programs.js';
import { validPreferenceEmail } from './events/preference.js';

// Only portal addresses are authoritative. An address entered on a previous form is not an identity.
const eligible = `WITH catalysts AS (
  SELECT DISTINCT c.id,c.user_id,c.person_id FROM coordinators c
  JOIN coordinator_roles cr ON cr.coordinator_id=c.id JOIN team_roles t ON t.id=cr.role_id
  WHERE t.kind='catalyst' AND c.archived_at IS NULL
), pilot AS (
  SELECT coalesce(a.canonical_user_id,u.id) AS id FROM users u LEFT JOIN event_user_aliases a ON a.alias_user_id=u.id
  WHERE u.platform='max' AND u.platform_user_id=$1 AND $1 ~ '^[1-9][0-9]{0,18}$'
), accounts AS (
  SELECT s.id AS staff_id,s.session_version,lower(trim(s.email)) AS email,cat.id AS catalyst,
    coalesce(sa.canonical_user_id,s.user_id,ca.canonical_user_id,c.user_id) AS uid,
    coalesce(s.person_id,c.person_id) AS pid,
    (coalesce(sa.canonical_user_id,s.user_id) IS NOT NULL AND c.user_id IS NOT NULL AND
      coalesce(sa.canonical_user_id,s.user_id)<>coalesce(ca.canonical_user_id,c.user_id))
      OR (s.person_id IS NOT NULL AND c.person_id IS NOT NULL AND s.person_id<>c.person_id) AS conflict
  FROM staff s LEFT JOIN coordinators c ON c.archived_at IS NULL AND (s.coordinator_id=c.id OR
      (s.coordinator_id IS NULL AND (s.user_id=c.user_id OR s.person_id=c.person_id)))
  LEFT JOIN catalysts cat ON cat.id=c.id
  LEFT JOIN event_user_aliases sa ON sa.alias_user_id=s.user_id
  LEFT JOIN event_user_aliases ca ON ca.alias_user_id=c.user_id
  WHERE s.active
), allowed AS (
  SELECT a.*, a.uid IN (SELECT id FROM pilot) AS personal,
    CASE WHEN NOT conflict AND num_nonnulls(uid,pid)=1 THEN coalesce('u'||uid,'p'||pid) END AS owner_ref
  FROM accounts a WHERE catalyst IS NOT NULL OR uid IN (SELECT id FROM pilot)
)`;

export async function emailCoverage(db: Pool, pilot: string) {
  const {rows} = await db.query(eligible + `
    SELECT (SELECT count(*)::int FROM catalysts) AS total,
      count(DISTINCT catalyst)::int AS active_accounts,
      count(DISTINCT catalyst) FILTER (WHERE email<>'')::int AS with_email,
      count(DISTINCT catalyst) FILTER (WHERE owner_ref IS NOT NULL AND email LIKE '%@%.%')::int AS linked,
      count(DISTINCT catalyst) FILTER (WHERE owner_ref IS NOT NULL AND email LIKE '%@%.%' AND
        (EXISTS (SELECT 1 FROM users u WHERE u.id=uid AND person_phone_key(u.phone) IS NOT NULL)
        OR EXISTS (SELECT 1 FROM persons p WHERE p.id=pid AND p.archived_at IS NULL AND person_phone_key(p.phone) IS NOT NULL)))::int AS with_phone,
      count(*) FILTER (WHERE personal AND owner_ref IS NOT NULL AND email LIKE '%@%.%')>0 AS pilot_email
    FROM allowed`,[pilot]);
  return rows[0];
}

async function find(client: PoolClient, pilot: string, email: string) {
  const {rows} = await client.query(eligible + ' SELECT * FROM allowed WHERE email=$2',[pilot,email]);
  return rows.length===1 && rows[0].owner_ref ? rows[0] : null;
}

export function requestEmail(db: Pool, mailer: Mailer, pilot = process.env.GROUP_SURVEY_PILOT) {
  return async (input: unknown, intent: unknown) => {
    if (!validPreferenceEmail(input) || (intent!=='join' && intent!=='open')) return 400;
    if (!mailer.configured || !pilot) return 503;
    const email = input.trim().toLowerCase();
    const token = randomBytes(32).toString('hex');
    const hash = createHash('sha256').update(token).digest('hex');
    const issue = await eventTransaction(db, async client=>{
      const actor = await find(client,pilot,email);
      if (!actor) return false;
      await client.query('SELECT id FROM staff WHERE id=$1 FOR UPDATE',[actor.staff_id]);
      await client.query("DELETE FROM group_email_access WHERE created_at < now()-interval '1 day'");
      const result = await client.query(`INSERT INTO group_email_access(token_hash,staff_id,session_version,owner_ref,intent,email)
        SELECT $1,$2,$3,$4,$5,$6 WHERE (SELECT count(*) FROM group_email_access WHERE staff_id=$2 AND created_at>now()-interval '1 hour')<5
        AND NOT EXISTS (SELECT FROM group_email_access WHERE staff_id=$2 AND created_at>now()-interval '1 minute')`,
        [hash,actor.staff_id,actor.session_version,actor.owner_ref,intent,email]);
      return result.rowCount===1;
    });
    if (issue) {
      try {
        await mailer.send({to:email,subject:'МБВ · Подтверждение почты для регистрации',
          text:'Для продолжения регистрации ('+(intent==='join'?'подбор группы':'открытие группы')+') откройте ссылку в течение 30 минут.\n\nhttps://5.23.48.25/group-form/'+intent+'#mail'+token+'\n\nНе пересылайте ссылку. Если вы не запрашивали письмо, просто проигнорируйте его.'});
      } catch {
        await db.query('DELETE FROM group_email_access WHERE token_hash=$1',[hash]);
        return 503;
      }
    }
    return 202;
  };
}

export async function emailOwner(client: PoolClient, pilot: string | undefined, hash: string, intent: string) {
  if (!pilot) return;
  const {rows:[link]} = await client.query(`SELECT * FROM group_email_access
    WHERE token_hash=$1 AND intent=$2 AND expires_at>now() AND used_at IS NULL FOR UPDATE`,[hash,intent]);
  if (!link) return;
  const actor = await find(client,pilot,link.email);
  if (!actor || actor.staff_id!==link.staff_id || actor.session_version!==link.session_version || actor.owner_ref!==link.owner_ref) return;
  return {ref:String(link.owner_ref), email:String(link.email), staffId:link.staff_id};
}
