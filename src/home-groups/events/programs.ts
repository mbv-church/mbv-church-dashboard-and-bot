import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { addEventDays, isEventDate, moscowDate, UUID, type CampaignFields, type CampaignPreview, type CampaignSummary, type CampaignBreakdown } from './contracts.js';

export class EventError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 413 | 503, message: string) { super(message); }
}

export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new EventError(400, 'Проверьте поля формы.');
  return value as Record<string, unknown>;
}

export function expectedVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new EventError(400, 'Укажите версию записи.');
  return value;
}

export function campaignFields(input: Record<string, unknown>, historical = false): CampaignFields {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  const { startDate, registrationOpen } = input;
  const durationDays = input.durationDays ?? 40;
  if (!title || title.length > 160 || description.length > 12000 || !isEventDate(startDate) || !isEventDate(registrationOpen)
      || typeof durationDays !== 'number' || !Number.isInteger(durationDays) || durationDays < 1 || durationDays > 3660) {
    throw new EventError(400, 'Проверьте тему, даты и длительность кампании.');
  }
  const endDate = addEventDays(startDate, durationDays - 1);
  const registrationClose = historical ? input.registrationClose ?? endDate : endDate;
  if (!isEventDate(endDate) || !isEventDate(registrationClose) || registrationOpen > registrationClose || registrationClose > endDate) {
    throw new EventError(400, 'Дата закрытия записи должна быть между открытием записи и окончанием кампании.');
  }
  return { title, description, startDate, durationDays, registrationOpen, registrationClose };
}

export async function eventTransaction<T>(db: Pool, action: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

const CURRENT = "kind = 'campaign' AND archived_at IS NULL AND deleted_at IS NULL";
const SUMMARY = `p.id, p.title, p.description, p.version,
  p.start_date::text AS "startDate", p.end_date::text AS "endDate", p.duration_days AS "durationDays",
  p.registration_open::text AS "registrationOpen", p.registration_close::text AS "registrationClose",
  p.archived_at IS NOT NULL AS archived,
  (SELECT count(*)::int FROM event_registrations r WHERE r.program_id = p.id) AS registered,
  (SELECT count(*)::int FROM event_kit_issues k JOIN event_registrations r ON r.id = k.registration_id
     WHERE r.program_id = p.id AND k.undone_at IS NULL) AS "kitsIssued",
  (SELECT count(DISTINCT r.event_registration_id)::int FROM requests r WHERE r.event_program_id = p.id
    AND r.type = 'join_group' AND r.status = 'Исполнена' AND r.group_id IS NOT NULL AND r.archived_at IS NULL) AS placed,
  (SELECT count(*)::int FROM groups g JOIN requests r ON r.id = g.source_request_id
    WHERE r.event_program_id = p.id AND g.status = 'Функционирует' AND g.archived_at IS NULL) AS "newGroups"`;

export async function lockEventProgram(client: PoolClient, id: string, writable = true): Promise<void> {
  const result = await client.query(
    `SELECT id FROM event_programs WHERE id = $1 AND deleted_at IS NULL
      AND (NOT $2 OR archived_at IS NULL) FOR UPDATE`, [id, writable],
  );
  if (result.rowCount !== 1) throw new EventError(409, 'Кампания была архивирована или удалена. Обновите страницу.');
}

async function currentPreview(db: Pool | PoolClient, lock = false): Promise<CampaignPreview['current']> {
  const { rows } = await db.query<NonNullable<CampaignPreview['current']>>(
    `SELECT p.id, p.version, p.title,
       (SELECT count(*)::int FROM event_messages m JOIN calendar_events e ON e.id = m.event_id
        WHERE e.program_id = p.id AND (m.state = 'scheduled' OR EXISTS (
          SELECT 1 FROM event_message_runs r JOIN event_message_recipients a ON a.run_id = r.id
          JOIN event_delivery_parts d ON d.recipient_id = a.id
          WHERE r.message_id = m.id AND d.state = 'pending'))) AS cancelling
     FROM event_programs p WHERE ${CURRENT} ${lock ? 'FOR UPDATE' : ''}`,
  );
  return rows[0] ?? null;
}

async function cancelProgramMessages(client: PoolClient, id: string): Promise<void> {
  await client.query(
    `UPDATE event_messages m SET state = 'cancelled', version = m.version + 1
     FROM calendar_events e WHERE e.id = m.event_id AND e.program_id = $1 AND m.state IN ('draft', 'scheduled')`, [id],
  );
  await client.query(
    `UPDATE event_message_runs r SET cancelled_at = now()
     FROM event_messages m JOIN calendar_events e ON e.id = m.event_id
     WHERE r.message_id = m.id AND e.program_id = $1 AND r.cancelled_at IS NULL AND EXISTS (
       SELECT 1 FROM event_message_recipients a JOIN event_delivery_parts d ON d.recipient_id = a.id
       WHERE a.run_id = r.id AND d.state IN ('pending', 'sending'))`, [id],
  );
  await client.query(
    `UPDATE event_delivery_parts d SET state = 'cancelled'
     FROM event_message_recipients a JOIN event_message_runs r ON r.id = a.run_id
       JOIN event_messages m ON m.id = r.message_id JOIN calendar_events e ON e.id = m.event_id
     WHERE d.recipient_id = a.id AND e.program_id = $1 AND d.state = 'pending'`, [id],
  );
}

async function generateDays(client: PoolClient, id: string, first: number, last: number): Promise<void> {
  await client.query(
    `INSERT INTO calendar_events (program_id, event_date, day_index)
     SELECT p.id, p.start_date + (day - 1), day
     FROM event_programs p CROSS JOIN generate_series($2::int, $3::int) AS day WHERE p.id = $1`,
    [id, first, last],
  );
}

export class EventPrograms {
  constructor(private readonly db: Pool) {}

  async list(archive = false, offset = 0): Promise<CampaignSummary[]> {
    const { rows } = await this.db.query<CampaignSummary>(
      `SELECT ${SUMMARY} FROM event_programs p WHERE kind = 'campaign' AND deleted_at IS NULL
       AND (archived_at IS NOT NULL) = $1 ORDER BY start_date DESC, id LIMIT 24 OFFSET $2`, [archive, offset],
    );
    return rows;
  }

  async get(id: string, db: Pool | PoolClient = this.db): Promise<CampaignSummary> {
    const { rows } = await db.query<CampaignSummary>(
      `SELECT ${SUMMARY} FROM event_programs p WHERE id = $1 AND kind = 'campaign' AND deleted_at IS NULL`, [id],
    );
    if (!rows[0]) throw new EventError(404, 'Кампания недоступна.');
    return rows[0];
  }

  async breakdown(id: string): Promise<CampaignBreakdown> {
    await this.get(id);
    const source = await this.db.query<{ label: string; count: number }>(
      `SELECT CASE r.source WHEN 'bot' THEN u.platform ELSE r.source END AS label,count(*)::int AS count
       FROM event_registrations r LEFT JOIN users u ON u.id = r.user_id WHERE r.program_id = $1 GROUP BY 1 ORDER BY 1`, [id],
    );
    const responses = await this.db.query<{ label: string; count: number }>(
      `SELECT coalesce(s.answers->>'mdgStatus','none') AS label,count(*)::int AS count
       FROM event_registrations r LEFT JOIN LATERAL (SELECT answers FROM event_surveys WHERE registration_id = r.id
       ORDER BY submitted_at DESC,id DESC LIMIT 1) s ON true WHERE r.program_id = $1 GROUP BY 1 ORDER BY 1`, [id],
    );
    return { channels: source.rows, answers: responses.rows };
  }

  async openRegistration(now = new Date()): Promise<{ id: string; title: string; started: boolean; endDate: string } | null> {
    const { rows } = await this.db.query<{ id: string; title: string; started: boolean; endDate: string }>(
      `SELECT id, title, start_date <= $1 AS started, end_date::text AS "endDate" FROM event_programs
       WHERE ${CURRENT} AND $1 BETWEEN registration_open AND end_date`, [moscowDate(now)],
    );
    return rows[0] ?? null;
  }

  async preview(): Promise<CampaignPreview> {
    return { current: await currentPreview(this.db) };
  }

  async create(body: unknown): Promise<CampaignSummary> {
    const input = record(body);
    const fields = campaignFields(input);
    const key = input.key;
    if (typeof key !== 'string' || !UUID.test(key)) throw new EventError(400, 'Нужен ключ создания кампании.');
    return eventTransaction(this.db, async (client) => {
      // При пустой базе ещё нет строки, которую могли бы заблокировать оба администратора.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('event_program_create'))");
      const payload = JSON.stringify(fields);
      const old = await client.query<{ id: string; same: boolean }>(
        'SELECT id, creation_payload = $2::jsonb AS same FROM event_programs WHERE creation_key = $1', [key, payload],
      );
      if (old.rows[0]) {
        if (!old.rows[0].same) throw new EventError(409, 'Этот запрос уже использован для другой кампании.');
        return this.get(old.rows[0].id, client);
      }
      const current = await currentPreview(client, true);
      if ((current?.id ?? null) !== input.previousId || (current?.version ?? null) !== input.previousVersion
          || (current !== null && (input.confirmArchive !== true || input.cancelling !== current.cancelling))) {
        throw new EventError(409, 'Текущая кампания или очередь изменились. Проверьте последствия ещё раз.');
      }
      if (current) {
        await client.query('UPDATE event_programs SET archived_at = now(), version = version + 1 WHERE id = $1', [current.id]);
        await cancelProgramMessages(client, current.id);
      }
      const id = randomUUID();
      await client.query(
        `INSERT INTO event_programs (id, kind, title, description, start_date, duration_days, registration_open,
            registration_close, creation_key, creation_payload)
         VALUES ($1, 'campaign', $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, fields.title, fields.description, fields.startDate, fields.durationDays, fields.registrationOpen, fields.registrationClose, key, payload],
      );
      await generateDays(client, id, 1, fields.durationDays);
      return this.get(id, client);
    });
  }

  async changePreview(id: string, body: unknown, db: Pool | PoolClient = this.db) {
    const input = record(body);
    const fields = campaignFields(input);
    const program = await this.get(id, db);
    const rows = await db.query<{ id: string; date: string; day: number | null; title: string; draftOnly: boolean; history: boolean }>(
      `SELECT e.id, e.event_date::text AS date, e.day_index AS day, e.title,
       e.version = 1 AND NOT EXISTS (SELECT 1 FROM calendar_event_files f WHERE f.event_id = e.id)
       AND NOT EXISTS (SELECT 1 FROM event_messages m WHERE m.event_id = e.id) AS "draftOnly",
       EXISTS (SELECT 1 FROM event_messages m WHERE m.event_id = e.id AND m.state = 'started') AS history
       FROM calendar_events e WHERE e.program_id = $1 AND e.deleted_at IS NULL ORDER BY e.event_date, e.id`, [id],
    );
    const days = Math.round((Date.parse(fields.startDate) - Date.parse(program.startDate)) / 86400000);
    const today = moscowDate();
    const end = addEventDays(fields.startDate, fields.durationDays - 1);
    const changes = rows.rows.map((row) => {
      const shift = input.shift === true && days !== 0 && !row.history && row.date >= today;
      const date = shift ? addEventDays(row.date, days) : row.date;
      return { ...row, dateAfter: date, shift, outside: date < fields.startDate || date > end };
    });
    const removed = changes.filter((row) => row.day !== null && row.day > fields.durationDays && row.draftOnly && !row.history && row.date >= today);
    const blocked = changes.filter((row) =>
      (row.day !== null && row.day > fields.durationDays && !removed.includes(row))
      || (fields.durationDays < program.durationDays && row.day === null && row.date >= today && row.dateAfter > end));
    const affected = changes.filter((event) => event.shift).map((event) => event.id);
    const messages = await db.query<{ id: string; title: string; before: Date; after: Date; state: string; relative: boolean }>(
      `SELECT id,title,scheduled_at AS before,scheduled_at + $2::int * interval '1 day' AS after,
         state, coalesce(schedule_spec ? 'offset',false) AS relative
       FROM event_messages WHERE event_id = ANY($1::uuid[]) AND scheduled_at IS NOT NULL AND state IN ('draft','scheduled')
       ORDER BY scheduled_at,id`, [affected, days],
    );
    return { program, fields, days, changes, removed, blocked, messages: messages.rows };
  }

  async change(id: string, body: unknown): Promise<CampaignSummary> {
    const input = record(body);
    const version = expectedVersion(input.version);
    if (input.confirm !== true) throw new EventError(400, 'Подтвердите изменения программы.');
    return eventTransaction(this.db, async (client) => {
      await lockEventProgram(client, id);
      const preview = await this.changePreview(id, body, client);
      const { fields, program, removed, blocked } = preview;
      if (program.version !== version) throw new EventError(409, 'Программа уже изменилась.');
      if (blocked.length) throw new EventError(409, 'Сначала перенесите события за новой границей программы.');
      const removing = removed.map((event) => event.id);
      if (removing.length) await client.query('DELETE FROM calendar_events WHERE id = ANY($1::uuid[])', [removing]);
      const shifting = preview.changes.filter((event) => event.shift && !removing.includes(event.id)).map((event) => event.id);
      if (shifting.length) {
        await client.query(
          'UPDATE calendar_events SET event_date = event_date + $2::int, version = version + 1 WHERE id = ANY($1::uuid[])', [shifting, preview.days],
        );
        await client.query(
           `UPDATE event_messages SET scheduled_at = scheduled_at + $2::int * interval '1 day',
             schedule_spec = CASE WHEN scheduled_at IS NULL THEN schedule_spec ELSE jsonb_set(coalesce(schedule_spec,'{}'), '{local}',
               to_jsonb(to_char((scheduled_at + $2::int * interval '1 day') AT TIME ZONE 'Europe/Moscow','YYYY-MM-DD"T"HH24:MI'))) END,
             state = 'draft', version = version + 1
           WHERE event_id = ANY($1::uuid[]) AND state IN ('draft', 'scheduled')`, [shifting, preview.days],
        );
      }
      await client.query(
        `UPDATE event_programs SET title = $2, description = $3, start_date = $4, duration_days = $5,
          registration_open = $6, registration_close = $7, version = version + 1 WHERE id = $1`,
        [id, fields.title, fields.description, fields.startDate, fields.durationDays, fields.registrationOpen, fields.registrationClose],
      );
      if (fields.durationDays > program.durationDays) await generateDays(client, id, program.durationDays + 1, fields.durationDays);
      return this.get(id, client);
    });
  }

  async deletePreview(id: string, db: Pool | PoolClient = this.db) {
    const program = await this.get(id, db);
    const { rows } = await db.query<{
      everIssued: boolean; everSent: boolean; uncertain: boolean; requests: number; events: number; cancelling: number;
    }>(
      `SELECT EXISTS (SELECT 1 FROM event_kit_issues k JOIN event_registrations r ON r.id = k.registration_id
                      WHERE r.program_id = $1) AS "everIssued",
       EXISTS (SELECT 1 FROM event_legacy_links WHERE program_id = $1 AND source = 'broadcasts') OR EXISTS (
         SELECT 1 FROM event_delivery_parts d JOIN event_message_recipients a ON a.id = d.recipient_id
         JOIN event_message_runs r ON r.id = a.run_id JOIN event_messages m ON m.id = r.message_id
         JOIN calendar_events e ON e.id = m.event_id WHERE e.program_id = $1 AND d.state = 'accepted') AS "everSent",
       EXISTS (SELECT 1 FROM event_delivery_parts d JOIN event_message_recipients a ON a.id = d.recipient_id
         JOIN event_message_runs r ON r.id = a.run_id JOIN event_messages m ON m.id = r.message_id
         JOIN calendar_events e ON e.id = m.event_id WHERE e.program_id = $1 AND d.state IN ('sending', 'unknown')) AS uncertain,
       (SELECT count(*)::int FROM requests WHERE event_program_id = $1) AS requests,
       (SELECT count(*)::int FROM calendar_events WHERE program_id = $1 AND deleted_at IS NULL) AS events,
       (SELECT count(*)::int FROM event_messages m JOIN calendar_events e ON e.id = m.event_id
         WHERE e.program_id = $1 AND m.state = 'scheduled') AS cancelling`, [id],
    );
    return { ...rows[0]!, version: program.version, registered: program.registered };
  }

  async remove(id: string, body: unknown): Promise<{ ok: true }> {
    const input = record(body);
    const version = expectedVersion(input.version);
    if (input.confirm !== true) throw new EventError(400, 'Подтвердите удаление кампании.');
    return eventTransaction(this.db, async (client) => {
      await lockEventProgram(client, id, false);
      const result = await this.deletePreview(id, client);
      if (result.version !== version) throw new EventError(409, 'Кампания изменилась. Откройте предупреждение снова.');
      if (result.everIssued || result.everSent || result.uncertain) {
        throw new EventError(409, 'Удаление недоступно: по кампании есть выдачи или фактические либо неподтверждённые отправки.');
      }
      await cancelProgramMessages(client, id);
      await client.query('UPDATE event_programs SET deleted_at = now(), version = version + 1 WHERE id = $1', [id]);
      return { ok: true };
    });
  }
}
