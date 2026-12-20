import type { Pool, PoolClient } from 'pg';
import { audienceError, EMAIL, PERSON_REF, resolveAudience } from './audience.js';
import { EventCalendar, eventId, lockCalendarEvent } from './calendar.js';
import { addEventDays, isEventDate } from './contracts.js';
import type { AudienceRole, EventAudience, EventMessage, MessageContent } from './message-contracts.js';
import { EventError, eventTransaction, expectedVersion, record } from './programs.js';

export const MESSAGE_FIELDS = `m.id, m.event_id AS "eventId", e.program_id AS "programId",
  e.event_date::text AS "eventDate", m.title, m.channel, m.content, m.audience, m.version, m.state,
  m.scheduled_at AS "scheduledAt"`;
const COUNTS = `coalesce(stats.accepted,0)::int AS accepted, coalesce(stats.failed,0)::int AS failed,
  coalesce(stats.unknown,0)::int AS unknown, coalesce(stats.pending,0)::int AS pending, CASE
    WHEN m.state <> 'started' THEN m.state
    WHEN stats.pending > 0 THEN 'sending'
    WHEN stats.unknown > 0 THEN 'unknown'
    WHEN stats.accepted > 0 AND stats.unsent > 0 THEN 'partial'
    WHEN stats.accepted > 0 THEN 'accepted'
    WHEN r.cancelled_at IS NOT NULL THEN 'cancelled'
    WHEN stats.failed > 0 THEN 'failed'
    WHEN stats.excluded > 0 THEN 'excluded'
    ELSE 'no_recipients' END AS status`;
const WITH_STATS = `LEFT JOIN event_message_runs r ON r.message_id = m.id
  LEFT JOIN LATERAL (
    SELECT count(*) FILTER (WHERE a.excluded_reason IS NOT NULL AND a.excluded_reason <> 'Исключён вручную') AS excluded,
      count(*) FILTER (WHERE d.state = 'accepted') AS accepted,
      count(*) FILTER (WHERE d.state IN ('failed', 'cancelled')) AS unsent,
      count(*) FILTER (WHERE d.state = 'failed') AS failed, count(*) FILTER (WHERE d.state = 'unknown') AS unknown,
      count(*) FILTER (WHERE d.state IN ('pending', 'sending')) AS pending
    FROM event_message_recipients a LEFT JOIN event_delivery_parts d ON a.id = d.recipient_id WHERE a.run_id = r.id
  ) stats ON true`;

const ROLES: readonly AudienceRole[] = ['participants', 'leaders', 'coordinators', 'distributors'];

function word(value: unknown, limit: number): string {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > limit || value.includes('\0')) throw new EventError(400, 'Проверьте длину текста.');
  return value.trim();
}

function list<T>(value: unknown, test: (item: unknown) => item is T, limit = 500): T[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > limit || !value.every(test)) throw new EventError(400, 'Проверьте выбранные значения.');
  return [...new Set(value)];
}

const ref = (item: unknown): item is string => typeof item === 'string' && PERSON_REF.test(item);
const positive = (item: unknown): item is number => typeof item === 'number' && Number.isSafeInteger(item) && item > 0;
const role = (item: unknown): item is AudienceRole => typeof item === 'string' && ROLES.includes(item as AudienceRole);
const key = (item: unknown): item is string => { try { eventId(item); return true; } catch { return false; } };

export function messageFields(body: unknown, programId: string | null) {
  const b = record(body);
  const title = word(b.title, 160);
  const channel = b.channel;
  if (!title || (channel !== 'max' && channel !== 'email')) throw new EventError(400, 'Укажите название сообщения и канал.');
  const raw = record(b.content ?? {});
  const content: MessageContent = { text: word(raw.text, 20000), subject: word(raw.subject, 200), files: list(raw.files, key, 10) };
  if (/[\r\n]/.test(content.subject)) throw new EventError(400, 'Тема письма должна быть одной строкой.');
  const a = record(b.audience);
  const scope = a.scope;
  if ((scope !== 'campaign' && scope !== 'groups' && scope !== 'manual') || (scope === 'campaign' && !programId)) {
    throw new EventError(400, 'Выберите допустимый охват аудитории.');
  }
  const audience: EventAudience = { scope, roles: list(a.roles, role, 4), groups: list(a.groups, positive),
    include: list(a.include, ref), exclude: list(a.exclude, ref) };
  return { title, channel, content, audience } as const;
}

export type MessageDb = Pool | PoolClient;
export const readEventMessage = async (db: MessageDb, id: string): Promise<EventMessage> => {
  const { rows } = await db.query<EventMessage>(
    `SELECT ${MESSAGE_FIELDS}, ${COUNTS} FROM event_messages m JOIN calendar_events e ON e.id = m.event_id
     LEFT JOIN event_programs p ON p.id = e.program_id ${WITH_STATS}
     WHERE m.id = $1 AND e.deleted_at IS NULL AND p.deleted_at IS NULL`, [id],
  );
  if (!rows[0]) throw new EventError(404, 'Сообщение недоступно.');
  return rows[0];
};

interface Options { testTarget?: { message: string; person: string; address: string } | null; enabled: boolean; email: boolean; max: boolean; mailLimit: number; storage?: string }
export function eventMessagingOptions(env: NodeJS.ProcessEnv, email: boolean, max: boolean): Options {
  const limit = Number(env.EVENT_EMAIL_MAX_BYTES);
  let testTarget: Options['testTarget'];
  if (env.EVENT_DELIVERY_TEST_TARGET !== undefined) {
    testTarget = null; // Ошибочная настройка блокирует все отправки, а не снимает ограничение.
    try {
      const value = JSON.parse(env.EVENT_DELIVERY_TEST_TARGET);
      if (typeof value.message === 'string' && /^[0-9a-f-]{36}$/.test(value.message) && PERSON_REF.test(value.person) && /^[0-9]+$/.test(value.address)) testTarget = value;
    } catch { /* Закрытый режим при ошибке конфигурации. */ }
  }
  return { testTarget, enabled: env.EVENT_DELIVERY_ENABLED === '1', email, max,
    mailLimit: Number.isSafeInteger(limit) && limit > 0 ? limit : 0, storage: env.EVENT_FILES_DIR };
}

export async function assertSendable(db: MessageDb, message: EventMessage, options: Options) {
  if (options.testTarget !== undefined) {
    const target = options.testTarget;
    const recipients = await resolveAudience(db, message);
    if (!target || message.id !== target.message || message.channel !== 'max' || message.audience.scope !== 'manual'
      || recipients.length !== 1 || recipients[0]?.personRef !== target.person || recipients[0]?.address !== target.address) {
      throw new EventError(403, 'Тестовый режим: разрешено только выбранное сообщение одному проверенному получателю MAX.');
    }
  }
  if (!options.enabled) throw new EventError(503, 'Отправки мероприятий пока выключены.');
  if (message.channel === 'max' && !options.max) throw new EventError(503, 'MAX не настроен.');
  if (message.channel === 'email' && (!options.email || !options.mailLimit)) throw new EventError(503, 'Почта или лимит письма не настроены.');
  if (!message.content.text && !message.content.files.length) throw new EventError(400, 'Добавьте текст или вложение.');
  if (message.channel === 'email' && !message.content.subject) throw new EventError(400, 'Укажите тему письма.');
  if (message.content.files.length) {
    if (!options.storage) throw new EventError(503, 'Хранилище вложений не настроено.');
    const { rows } = await db.query<{ bytes: number; n: number }>(
      'SELECT coalesce(sum(byte_size)::int,0) AS bytes, count(*)::int AS n FROM event_files WHERE id = ANY($1::uuid[])',
      [message.content.files],
    );
    if (rows[0]!.n !== message.content.files.length) throw new EventError(409, 'Одно из вложений недоступно.');
    if (message.channel === 'email' && mimeBytes(rows[0]!.bytes, message) > options.mailLimit) {
      throw new EventError(400, 'Вложения и текст превышают почтовый лимит с учётом MIME-кодирования.');
    }
  } else if (message.channel === 'email' && mimeBytes(0, message) > options.mailLimit) {
    throw new EventError(400, 'Текст превышает почтовый лимит с учётом MIME-кодирования.');
  }
}

function mimeBytes(bytes: number, message: EventMessage): number {
  return Math.ceil(bytes * 1.4) + Buffer.byteLength(message.content.text) * 4 + 4096 + 2048 * message.content.files.length;
}

export async function replaceMessageFiles(db: PoolClient, id: string, files: string[]) {
  await db.query('DELETE FROM event_message_files WHERE message_id = $1', [id]);
  await db.query(
    'INSERT INTO event_message_files (message_id, file_id, position) SELECT $1, id, n FROM unnest($2::uuid[]) WITH ORDINALITY AS f(id, n)',
    [id, files],
  );
}

export class EventMessages {
  private readonly calendar: EventCalendar;
  constructor(private readonly db: Pool, private readonly options: Options) { this.calendar = new EventCalendar(db); }

  async list(input: { event?: string; program?: string; status?: string; offset?: number }) {
    const { rows } = await this.db.query<EventMessage>(
      `SELECT * FROM (
        SELECT ${MESSAGE_FIELDS}, ${COUNTS} FROM event_messages m JOIN calendar_events e ON e.id = m.event_id
          LEFT JOIN event_programs p ON p.id = e.program_id ${WITH_STATS}
        WHERE e.deleted_at IS NULL AND p.deleted_at IS NULL
          AND ($1::uuid IS NULL OR e.id = $1) AND ($2::uuid IS NULL OR e.program_id = $2)
      ) x WHERE $3::text IS NULL OR status = $3 OR ($3 = 'errors' AND status IN ('failed', 'partial', 'unknown', 'excluded'))
      ORDER BY "eventDate", "scheduledAt" NULLS LAST, id LIMIT 50 OFFSET $4`,
      [input.event ?? null, input.program ?? null, input.status ?? null, input.offset ?? 0],
    );
    return rows;
  }

  async save(event: string, id: string | null, body: unknown) {
    return eventTransaction(this.db, async (client) => {
      await lockCalendarEvent(client, event);
      const parent = await this.calendar.get(event, true, client);
      const fields = messageFields(body, parent.programId);
      const previous = id ? await readEventMessage(client, id) : null;
      if (previous && (previous.eventId !== event || previous.version !== expectedVersion(record(body).version)
          || !['draft', 'scheduled'].includes(previous.state))) throw new EventError(409, 'Сообщение изменилось или уже отправляется.');
      if (fields.content.files.length) {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM event_files f WHERE id = ANY($1::uuid[]) AND (
             EXISTS (SELECT 1 FROM calendar_event_files WHERE event_id = $2 AND file_id = f.id)
             OR EXISTS (SELECT 1 FROM event_message_files WHERE message_id = $3 AND file_id = f.id)
             OR EXISTS (SELECT 1 FROM event_template_files l JOIN event_templates t ON t.id = l.template_id
                        WHERE l.file_id = f.id AND (t.program_id IS NULL OR t.program_id = $4))
           )`, [fields.content.files, event, id, parent.programId],
        );
        if (rows[0]!.n !== fields.content.files.length) throw new EventError(400, 'Проверьте принадлежность вложений.');
      }
      const values = [fields.title, fields.channel, JSON.stringify(fields.content), JSON.stringify(fields.audience)];
      if (previous?.state === 'scheduled') {
        const next = { ...previous, ...fields };
        await assertSendable(client, next, this.options);
        const reason = audienceError(next.channel, next.audience, await resolveAudience(client, next));
        if (reason) throw new EventError(400, reason);
      }
      if (id) await client.query(
        'UPDATE event_messages SET title = $1, channel = $2, content = $3, audience = $4, version = version + 1 WHERE id = $5',
        [...values, id],
      );
      else {
        const { rows } = await client.query<{ id: string }>(
          'INSERT INTO event_messages (title, channel, content, audience, event_id) VALUES ($1,$2,$3,$4,$5) RETURNING id', [...values, event],
        );
        id = rows[0]!.id;
      }
      await replaceMessageFiles(client, id, fields.content.files);
      return readEventMessage(client, id);
    });
  }

  async preview(id: string) {
    const message = await readEventMessage(this.db, id);
    const recipients = await resolveAudience(this.db, message);
    let error = audienceError(message.channel, message.audience, recipients);
    try { await assertSendable(this.db, message, this.options); }
    catch (reason) {
      if (!(reason instanceof EventError)) throw reason;
      error ??= reason.message;
    }
    return { message, recipients: recipients.slice(0, 100), total: recipients.length, eligible: recipients.filter((r) => r.address !== null).length, error };
  }

  async schedule(id: string, body: unknown, immediate = false) {
    const b = record(body);
    const version = expectedVersion(b.version);
    if (b.confirm !== true) throw new EventError(400, 'Подтвердите отправку после предпросмотра.');
    return eventTransaction(this.db, async (client) => {
      const initial = await readEventMessage(client, id);
      await lockCalendarEvent(client, initial.eventId);
      const message = await readEventMessage(client, id);
      if (message.version !== version || !['draft', 'scheduled'].includes(message.state)) throw new EventError(409, 'Сообщение изменилось или уже отправляется.');
      const relative = typeof b.offset === 'number' && Number.isInteger(b.offset) && Math.abs(b.offset) <= 30
        && typeof b.time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(b.time)
        ? { offset: b.offset, time: b.time } : null;
      const absolute = typeof b.at === 'string' && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(b.at)
        && isEventDate(b.at.slice(0, 10)) ? b.at : null;
      const time = relative ? addEventDays(message.eventDate, relative.offset) + 'T' + relative.time : absolute;
      const at = immediate ? new Date() : time ? new Date(time + ':00+03:00') : null;
      if (!at || (!immediate && at.getTime() <= Date.now())) throw new EventError(400, 'Укажите будущее время по Москве.');
      await assertSendable(client, message, this.options);
      const reason = audienceError(message.channel, message.audience, await resolveAudience(client, message));
      if (reason) throw new EventError(400, reason);
      await client.query(
        `UPDATE event_messages SET state = 'scheduled', scheduled_at = $2, schedule_spec = $3, version = version + 1 WHERE id = $1`,
        [id, at, JSON.stringify({ local: time, immediate, ...relative })],
      );
      return readEventMessage(client, id);
    });
  }

  async batch(body: unknown) {
    const items = record(body).items;
    if (!Array.isArray(items) || items.length === 0 || items.length > 50) throw new EventError(400, 'Выберите от одного до 50 сообщений.');
    const results: { id: string; ok: boolean; message?: string }[] = [];
    for (const raw of items) {
      const item = record(raw);
      const id = eventId(item.id);
      try { await this.schedule(id, item); results.push({ id, ok: true }); }
      catch (error) {
        if (!(error instanceof EventError)) throw error;
        results.push({ id, ok: false, message: error.message });
      }
    }
    return results;
  }

  async journal(id: string, offset: number) {
    await readEventMessage(this.db, id);
    const { rows } = await this.db.query(
      `SELECT a.person_ref AS "personRef", a.address, a.excluded_reason AS reason,
        coalesce((SELECT jsonb_agg(jsonb_build_object('position', d.position, 'state', d.state,
          'attempts', d.attempts, 'error', d.error_code, 'providerId', d.provider_id, 'acceptedAt', d.accepted_at,
          'nextAttemptAt', d.next_attempt_at) ORDER BY d.position) FROM event_delivery_parts d WHERE d.recipient_id = a.id), '[]') AS parts
       FROM event_message_runs r JOIN event_message_recipients a ON a.run_id = r.id
       WHERE r.message_id = $1 ORDER BY a.person_ref LIMIT 50 OFFSET $2`, [id, offset],
    );
    return rows;
  }

  async queueAction(id: string, body: unknown, retry: boolean) {
    const b = record(body);
    if (b.confirm !== true) throw new EventError(400, 'Подтвердите действие.');
    return eventTransaction(this.db, async (client) => {
      const initial = await readEventMessage(client, id);
      await lockCalendarEvent(client, initial.eventId);
      const message = await readEventMessage(client, id);
      if (message.version !== expectedVersion(b.version)) throw new EventError(409, 'Сообщение уже изменилось.');
      if (retry && !this.options.enabled) throw new EventError(503, 'Отправки мероприятий пока выключены.');
      if (retry) {
        const result = await client.query(
          `UPDATE event_delivery_parts d SET state = 'pending', attempts = 0, next_attempt_at = now()
          FROM event_message_recipients a JOIN event_message_runs r ON r.id = a.run_id
          WHERE a.id = d.recipient_id AND r.message_id = $1 AND r.cancelled_at IS NULL
            AND d.state = 'failed' AND d.error_code = 'retry_exhausted'`, [id],
        );
        if (!result.rowCount) throw new EventError(409, 'Нет ошибок, которые можно безопасно повторить.');
      } else {
        await client.query("UPDATE event_messages SET state = 'cancelled' WHERE id = $1 AND state IN ('draft','scheduled')", [id]);
        await client.query('UPDATE event_message_runs SET cancelled_at = now() WHERE message_id = $1 AND cancelled_at IS NULL', [id]);
        await client.query(
          `UPDATE event_delivery_parts d SET state = 'cancelled' FROM event_message_recipients a
           JOIN event_message_runs r ON r.id = a.run_id WHERE d.recipient_id = a.id AND r.message_id = $1 AND d.state = 'pending'`, [id],
        );
      }
      await client.query('UPDATE event_messages SET version = version + 1 WHERE id = $1', [id]);
      return readEventMessage(client, id);
    });
  }

  async resolveUnknown(id: string, body: unknown) {
    const b = record(body);
    const person = b.person;
    const position = expectedVersion(b.position);
    const verdict = b.verdict;
    if (b.confirm !== true || !ref(person) || (verdict !== 'accepted' && verdict !== 'failed')) {
      throw new EventError(400, 'Подтвердите результат проверки у провайдера.');
    }
    const message = await readEventMessage(this.db, id);
    const changed = await this.db.query(
      `UPDATE event_delivery_parts d SET state = $4, error_code = $5
       FROM event_message_recipients a JOIN event_message_runs r ON r.id = a.run_id
       WHERE d.recipient_id = a.id AND r.message_id = $1 AND a.person_ref = $2
         AND d.position = $3 AND d.state = 'unknown'`,
      [message.id, person, position, verdict, verdict === 'accepted' ? 'verified_by_admin' : 'retry_exhausted'],
    );
    if (!changed.rowCount) throw new EventError(409, 'Результат по этой части уже изменился.');
    return { ok: true };
  }

  async email(person: string, body: unknown, actor: string) {
    if (!ref(person)) throw new EventError(400, 'Выберите человека.');
    const b = record(body);
    const address = word(b.email, 254);
    const source = word(b.source, 160);
    if (b.disabled === true) {
      await this.db.query('UPDATE event_person_emails SET disabled_at = now() WHERE person_ref = $1', [person]);
      return { ok: true };
    }
    if (!EMAIL.test(address) || !source || b.consent !== true) throw new EventError(400, 'Укажите адрес и подтвердите разрешение на отправку материалов.');
    const { rowCount } = await this.db.query(
      `INSERT INTO event_person_emails (person_ref, email, consent_source, consented_at)
       SELECT $1, $2, $3, now() WHERE EXISTS (SELECT 1 FROM users WHERE 'u' || id = $1)
         OR EXISTS (SELECT 1 FROM persons WHERE 'p' || id = $1 AND archived_at IS NULL)
       ON CONFLICT (person_ref) DO UPDATE SET email = excluded.email, consent_source = excluded.consent_source,
       consented_at = excluded.consented_at, disabled_at = NULL`, [person, address, source + ' (' + actor + ')'],
    );
    if (!rowCount) throw new EventError(404, 'Карточка недоступна.');
    return { ok: true };
  }

  async people(search: string) {
    if (search.trim().length < 3 || search.length > 100) return [];
    const { rows } = await this.db.query<{ ref: string; name: string; hasMax: boolean; hasEmail: boolean }>(
      `SELECT p.ref, p.name, p.has_max AS "hasMax", (e.email IS NOT NULL AND e.disabled_at IS NULL) AS "hasEmail"
       FROM (SELECT 'u' || id AS ref, full_name AS name, platform = 'max' AND material_channel IS DISTINCT FROM 'email' AS has_max FROM users
             UNION ALL SELECT 'p' || id, full_name, false FROM persons WHERE archived_at IS NULL) p
       LEFT JOIN event_person_emails e ON e.person_ref = p.ref
       WHERE position(lower($1) in lower(p.name)) > 0 ORDER BY p.name, p.ref LIMIT 30`, [search.trim()],
    );
    return rows;
  }
}
