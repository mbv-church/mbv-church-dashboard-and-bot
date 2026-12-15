import { createHash } from 'node:crypto';
import type { ScheduleOptions } from '../../broadcast/schedule.js';
import { addEventDays, type CampaignFields } from './contracts.js';
import type { Pool } from 'pg';
import { campaignFields, EventError, eventTransaction, record } from './programs.js';
import { eventId } from './calendar.js';

const uniqueIntegers = (value: unknown) => {
  if (!Array.isArray(value) || !value.every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0) || new Set(value).size !== value.length) {
    throw new EventError(400, 'Сопоставление должно содержать явный список уникальных идентификаторов.');
  }
  return value as number[];
};

export async function importLegacyCampaign(db: Pool, body: unknown, apply: boolean) {
  const b = record(body);
  const fields = campaignFields(b, true);
  const id = eventId(b.id);
  const users = uniqueIntegers(b.users);
  const requests = uniqueIntegers(b.requests);
  const days = uniqueIntegers(b.days);
  if (days.some((day) => day > fields.durationDays)) throw new EventError(400, 'Материал лежит за пределами программы.');
  return eventTransaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('event_program_create'))");
    if (b.current === true && apply) {
      // Сверка и перенос не должны разойтись с последней регистрацией или выдачей.
      await client.query('LOCK TABLE users, requests, campaign_days, broadcasts, deliveries IN SHARE ROW EXCLUSIVE MODE');
      const existing = await client.query('SELECT id FROM event_programs WHERE id = $1', [id]);
      if (!existing.rowCount) {
        const snapshot = await legacySnapshot(client);
        if (snapshot.fingerprint !== b.fingerprint) throw new EventError(409, 'Данные изменились. Обновите сверку перед переносом.');
        if (snapshot.pending > 0) throw new EventError(409, 'Дождитесь завершения прежних рассылок перед переносом.');
        const occupied = await client.query("SELECT 1 FROM event_programs WHERE kind = 'campaign'");
        if (occupied.rowCount) throw new EventError(409, 'Кампании уже перенесены. Обновите страницу.');
      }
    }
    const { rows } = await client.query<{ users: number; requests: number; days: number; orphanedDeliveries: number; unmatchedUsers: number; unmatchedRequests: number; unmatchedDays: number; unmatchedBroadcasts: number }>(
      `SELECT (SELECT count(*)::int FROM users WHERE id = ANY($1::bigint[]) AND registration_no IS NOT NULL AND registered_at IS NOT NULL) AS users,
        (SELECT count(*)::int FROM requests WHERE id = ANY($2::bigint[]) AND user_id = ANY($1::bigint[])) AS requests,
        (SELECT count(*)::int FROM campaign_days WHERE day = ANY($3::int[])) AS days,
        (SELECT count(*)::int FROM deliveries WHERE broadcast_key = ANY($4::text[]) AND NOT (user_id = ANY($1::bigint[]))) AS "orphanedDeliveries",
        (SELECT count(*)::int FROM users WHERE registration_no IS NOT NULL AND NOT (id = ANY($1::bigint[]))) AS "unmatchedUsers",
        (SELECT count(*)::int FROM requests WHERE NOT (id = ANY($2::bigint[]))) AS "unmatchedRequests",
        (SELECT count(*)::int FROM campaign_days WHERE NOT (day = ANY($3::int[]))) AS "unmatchedDays",
        (SELECT count(*)::int FROM broadcasts WHERE key LIKE 'day:%' AND NOT (key = ANY($4::text[]))) AS "unmatchedBroadcasts"`,
      [users, requests, days, days.map((day) => 'day:' + day)],
    );
    const report = rows[0]!;
    if (report.users !== users.length || report.requests !== requests.length || report.days !== days.length || report.orphanedDeliveries > 0) {
      if (apply) throw new EventError(409, 'Часть записей не совпала с сопоставлением. Проверьте отчёт до переноса.');
      return { applied: false, conflicts: true, ...report };
    }
    const manifest = JSON.stringify({ ...fields, users, requests, days, ...(b.current === true ? { current: true, fingerprint: b.fingerprint } : {}) });
    if (!apply) return { applied: false, conflicts: false, ...report };
    const previous = await client.query<{ same: boolean }>(
      'SELECT creation_payload = $2::jsonb AS same FROM event_programs WHERE id = $1 FOR UPDATE', [id, manifest],
    );
    if (previous.rows[0]) {
      if (!previous.rows[0].same) throw new EventError(409, 'Кампания уже перенесена по другому сопоставлению.');
      return { applied: false, alreadyApplied: true, conflicts: false, ...report };
    }
    const collisions = await client.query(
      `SELECT 1 FROM event_legacy_links WHERE (source = 'users' AND source_key = ANY($1::text[]))
        OR (source = 'requests' AND source_key = ANY($2::text[]))
        OR (source = 'campaign_days' AND source_key = ANY($3::text[])) LIMIT 1`, [users, requests, days],
    );
    if (collisions.rowCount) throw new EventError(409, 'Эти записи уже связаны с другой программой.');
    await client.query(
      `INSERT INTO event_programs (id,kind,title,description,start_date,duration_days,registration_open,registration_close,
        archived_at,creation_key,creation_payload) VALUES ($1,'campaign',$2,$3,$4,$5,$6,$7,CASE WHEN $9 THEN NULL ELSE now() END,$1,$8)`,
      [id, fields.title, fields.description, fields.startDate, fields.durationDays, fields.registrationOpen, fields.registrationClose, manifest, b.current === true],
    );
    await client.query(
      `INSERT INTO calendar_events (program_id,event_date,day_index)
        SELECT $1,$2::date + (n-1),n FROM generate_series(1,$3::int) n`, [id, fields.startDate, fields.durationDays],
    );
    await client.query(
      `INSERT INTO event_registrations (program_id,user_id,registration_no,registered_at,source)
        SELECT $1,id,registration_no,registered_at,'legacy' FROM users WHERE id = ANY($2::bigint[])`, [id, users],
    );
    await client.query(
      `INSERT INTO event_surveys (registration_id,schema_version,source,submission_id,answers,submitted_at)
       SELECT r.id,1,'legacy',u.id::text,jsonb_build_object('fio',u.full_name,'phone',u.phone,'church',u.church,
         'mdgStatus',u.mdg_status,'location',u.location,'age',u.age,'schedule',u.schedule_raw,'address',u.address_raw,
         'hobby',u.hobby,'profession',u.profession,'family',u.family_status),u.registered_at
       FROM event_registrations r JOIN users u ON u.id = r.user_id WHERE r.program_id = $1`, [id],
    );
    await client.query(
      `INSERT INTO event_kit_issues (registration_id,issued_at,issued_by)
       SELECT r.id,u.kit_issued_at,coalesce(u.kit_issued_by,'историческая запись')
       FROM event_registrations r JOIN users u ON u.id = r.user_id WHERE r.program_id = $1 AND u.kit_issued_at IS NOT NULL`, [id],
    );
    await client.query(
      `UPDATE requests q SET event_program_id = $1,event_registration_id = r.id FROM event_registrations r
       WHERE q.id = ANY($2::bigint[]) AND q.user_id = r.user_id AND r.program_id = $1`, [id, requests],
    );
    await client.query(
      `INSERT INTO event_messages (event_id,title,channel,content,audience,state,template_slot)
       SELECT e.id,'Материал дня ' || d.day,'max',jsonb_build_object('text',coalesce(b.body,d.content),'subject','','files','[]'::jsonb),
         '{"scope":"campaign","roles":["participants"],"groups":[],"include":[],"exclude":[]}'::jsonb,
         CASE WHEN b.key IS NULL THEN 'draft' ELSE 'started' END,'participants'
       FROM campaign_days d JOIN calendar_events e ON e.program_id = $1 AND e.day_index = d.day
       LEFT JOIN broadcasts b ON b.key = 'day:' || d.day WHERE d.day = ANY($2::int[])`, [id, days],
    );
    await client.query(
      `INSERT INTO event_message_runs (message_id,message_version,snapshot,started_at,cancelled_at)
       SELECT m.id,m.version,jsonb_build_object('legacyKey',b.key,'text',b.body),b.created_at,
         CASE WHEN b.finished_at IS NULL THEN now() END
       FROM event_messages m JOIN calendar_events e ON e.id = m.event_id JOIN broadcasts b ON b.key = 'day:' || e.day_index
       WHERE e.program_id = $1`, [id],
    );
    await client.query(
      `INSERT INTO event_message_recipients (run_id,person_ref,address)
       SELECT r.id,'u'||d.user_id,coalesce(nullif(u.chat_id,''), 'legacy:' || u.id)
       FROM event_message_runs r JOIN event_messages m ON m.id = r.message_id JOIN calendar_events e ON e.id = m.event_id
       JOIN deliveries d ON d.broadcast_key = r.snapshot->>'legacyKey' JOIN users u ON u.id = d.user_id WHERE e.program_id = $1`, [id],
    );
    await client.query(
      `INSERT INTO event_delivery_parts (recipient_id,position,payload,state,attempts,accepted_at,error_code)
       SELECT a.id,1,jsonb_build_object('kind','text','text',r.snapshot->>'text'),
         CASE d.status WHEN 'sent' THEN 'accepted' WHEN 'pending' THEN 'cancelled' ELSE 'failed' END,
         d.attempts,d.sent_at,CASE d.status WHEN 'blocked' THEN 'blocked' WHEN 'failed' THEN 'legacy_failed' END
       FROM event_message_recipients a JOIN event_message_runs r ON r.id = a.run_id
       JOIN event_messages m ON m.id = r.message_id JOIN calendar_events e ON e.id = m.event_id
       JOIN deliveries d ON d.broadcast_key = r.snapshot->>'legacyKey' AND a.person_ref = 'u'||d.user_id WHERE e.program_id = $1`, [id],
    );
    await client.query(
      `INSERT INTO event_legacy_links (source,source_key,program_id,target_id)
       SELECT 'users',user_id::text,$1,id FROM event_registrations WHERE program_id = $1
       UNION ALL SELECT 'requests',q.id::text,$1,q.event_registration_id FROM requests q WHERE q.event_program_id = $1
       UNION ALL SELECT 'campaign_days',e.day_index::text,$1,m.id FROM event_messages m JOIN calendar_events e ON e.id = m.event_id WHERE e.program_id = $1
       UNION ALL SELECT 'broadcasts',r.snapshot->>'legacyKey',$1,r.id FROM event_message_runs r JOIN event_messages m ON m.id = r.message_id
         JOIN calendar_events e ON e.id = m.event_id WHERE e.program_id = $1
         AND EXISTS (SELECT 1 FROM deliveries d WHERE d.broadcast_key = r.snapshot->>'legacyKey' AND d.status = 'sent')`, [id],
    );
    return { applied: true, conflicts: false, ...report };
  });
}


/** Предварительная сверка содержит только агрегаты; ответы людей остаются на сервере. */
async function legacySnapshot(db: Pick<Pool, 'query'>) {
  const users = await db.query("SELECT * FROM users WHERE registration_no IS NOT NULL AND registered_at IS NOT NULL ORDER BY id");
  const requests = await db.query('SELECT * FROM requests WHERE user_id = ANY($1::bigint[]) ORDER BY id', [users.rows.map((r) => r.id)]);
  const days = await db.query('SELECT * FROM campaign_days ORDER BY day');
  const deliveries = await db.query("SELECT d.* FROM deliveries d JOIN broadcasts b ON b.key=d.broadcast_key WHERE b.key LIKE 'day:%' ORDER BY d.id");
  const broadcasts = await db.query("SELECT * FROM broadcasts WHERE key LIKE 'day:%' ORDER BY key");
  const fingerprint = createHash('sha256').update(JSON.stringify([users.rows, requests.rows, days.rows, broadcasts.rows, deliveries.rows])).digest('hex');
  return { users: users.rows.map((r) => Number(r.id)), requests: requests.rows.map((r) => Number(r.id)), days: days.rows.map((r) => Number(r.day)),
    kits: users.rows.filter((r) => r.kit_issued_at).length,
    firstRegistration: users.rows.length ? new Date(Math.min(...users.rows.map((r) => new Date(r.registered_at).getTime()))).toISOString().slice(0, 10) : null,
    pending: deliveries.rows.filter((r) => r.status === 'pending').length,
    sent: deliveries.rows.filter((r) => r.status === 'sent').length,
    fingerprint };
}

export async function currentLegacyPreview(db: Pool, schedule: ScheduleOptions, title: string) {
  const snapshot = await legacySnapshot(db);
  const end = addEventDays(schedule.startDate, schedule.totalDays - 1);
  const fields: CampaignFields = { title, description: '', startDate: schedule.startDate, durationDays: schedule.totalDays,
    registrationOpen: snapshot.firstRegistration && snapshot.firstRegistration < end ? snapshot.firstRegistration : schedule.startDate, registrationClose: end };
  return { fields, fingerprint: snapshot.fingerprint, registered: snapshot.users.length, kitsIssued: snapshot.kits,
    requests: snapshot.requests.length, materials: snapshot.days.length, sent: snapshot.sent, pending: snapshot.pending };
}

export async function connectCurrentLegacy(db: Pool, schedule: ScheduleOptions, body: unknown) {
  const b = record(body);
  if (b.confirm !== true) throw new EventError(400, 'Подтвердите сверенные данные кампании.');
  const fields = campaignFields(record(b.fields), true);
  // Календарь восстанавливаем именно из действующего расписания, не из произвольной даты формы.
  if (fields.startDate !== schedule.startDate || fields.durationDays !== schedule.totalDays) throw new EventError(409, 'Расписание изменилось. Обновите сверку.');
  const prior = await db.query<{ creation_payload: Record<string, unknown> }>('SELECT creation_payload FROM event_programs WHERE id = $1', [eventId(b.key)]);
  if (prior.rows[0]) {
    const payload = prior.rows[0].creation_payload;
    if (payload.current !== true || payload.fingerprint !== b.fingerprint || JSON.stringify(campaignFields(payload, true)) !== JSON.stringify(fields)) {
      throw new EventError(409, 'Этот ключ уже использован для другого переноса.');
    }
    return { id: eventId(b.key) };
  }
  const snapshot = await legacySnapshot(db);
  if (snapshot.fingerprint !== b.fingerprint) throw new EventError(409, 'Данные изменились. Обновите сверку.');
  const id = eventId(b.key);
  await importLegacyCampaign(db, { ...fields, id, users: snapshot.users, requests: snapshot.requests, days: snapshot.days,
    current: true, fingerprint: b.fingerprint }, true);
  return { id };
}
