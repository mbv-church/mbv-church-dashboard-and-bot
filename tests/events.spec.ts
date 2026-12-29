import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createEventsApi } from '../src/home-groups/events/api.js';
import { EventCalendar } from '../src/home-groups/events/calendar.js';
import { addEventDays, eventRights, moscowDate } from '../src/home-groups/events/contracts.js';
import { connectCurrentLegacy, currentLegacyPreview, importLegacyCampaign } from '../src/home-groups/events/legacy.js';
import { EventTemplates } from '../src/home-groups/events/templates.js';
import { RequestsRepo } from '../src/db/repos/requests.repo.js';
import { linkEventIdentity } from '../src/home-groups/events/identity.js';
import { EventKits } from '../src/home-groups/events/kits.js';
import { EventMessages, eventMessagingOptions } from '../src/home-groups/events/messages.js';
import { EventPrograms } from '../src/home-groups/events/programs.js';
import { EventRegistrations } from '../src/home-groups/events/registrations.js';
import { EventWorker, type EventTransport } from '../src/home-groups/events/worker.js';
import { logger } from '../src/logger.js';
import { seedUser, setupTestDb, truncateAll } from './helpers/testDb.js';

let db: Pool;
const maximum = eventRights({ role: 'super', person: null });
const coordinator = eventRights({ role: 'admin', person: { teamKinds: ['coordinator'] } });
const catalyst = eventRights({ role: 'readonly', person: { teamKinds: ['catalyst', 'coordinator'] } });
const options = eventMessagingOptions({ EVENT_DELIVERY_ENABLED: '1' }, false, true);

beforeAll(async () => { db = await setupTestDb(); });
beforeEach(async () => truncateAll(db));
afterAll(async () => { await db?.end(); });

const fields = (startDate = moscowDate()) => ({
  key: randomUUID(), title: 'Весенняя кампания', startDate, registrationOpen: startDate,
  description: '', previousId: null, previousVersion: null, cancelling: 0,
});

describe('Мероприятия', () => {
  test('согласованная дата окончания, повтор запроса и конфликт между администраторами', async () => {
    const programs = new EventPrograms(db);
    const input = fields('2027-03-01');
    const result = await Promise.allSettled([programs.create(input), programs.create({ ...input, key: randomUUID() })]);
    expect(result.filter((row) => row.status === 'fulfilled')).toHaveLength(1);
    expect(result.filter((row) => row.status === 'rejected')).toHaveLength(1);
    const active = (await programs.list())[0]!;
    expect(active).toMatchObject({ endDate: '2027-04-09', registered: 0, kitsIssued: 0 });
    expect((await db.query('SELECT id FROM calendar_events')).rowCount).toBe(40);
    if (result[0]?.status === 'fulfilled') expect(await programs.create(input)).toMatchObject({ id: active.id });
  });

  test('личный координатор не читает кампанию или её события, катализатор не может менять кампанию', async () => {
    const row = await new EventPrograms(db).create(fields());
    const month = row.startDate.slice(0, 7);
    const events = createEventsApi(db);
    const call = (path: string, method: string, rights = maximum) => events(new URL('http://localhost/api/v1/events/' + path), method, rights, {}, 'тест');
    await events(new URL('http://localhost/api/v1/events/calendar/create'), 'POST', maximum,
      { title: 'Молитвенный вечер', date: row.startDate }, 'тест');
    await expect(call('campaigns', 'GET', coordinator)).rejects.toMatchObject({ status: 403 });
    await expect(call('campaigns/create', 'POST', catalyst)).rejects.toMatchObject({ status: 403 });
    await expect(call('calendar?month=' + month, 'GET', coordinator)).resolves.toMatchObject([{ title: 'Молитвенный вечер' }]);
    const calendar = new EventCalendar(db);
    const [day] = await calendar.month(month, true, row.id);
    expect(day).toBeDefined();
    await expect(call('calendar/' + day!.id + '/files', 'GET', coordinator)).rejects.toMatchObject({ status: 404 });
    await expect(call('calendar/' + day!.id + '/files', 'GET', catalyst)).resolves.toEqual([]);
  });

  test('повторное участие хранит старые ответы, сохраняет один открытый подбор и даёт отдельную выдачу', async () => {
    const user = await seedUser(db, { id: '90', platform: 'max' });
    const programs = new EventPrograms(db);
    const registrations = new EventRegistrations(db);
    const kits = new EventKits(db);
    const old = await programs.create(fields());
    const first = await registrations.bot(old.id, user, { mdgStatus: 'join', address: 'Первый адрес' });
    const firstAgain = await registrations.bot(old.id, user, { mdgStatus: 'join', address: 'Первый адрес' });
    expect(firstAgain.number).toBe(first.number);
    const results = await Promise.all([kits.set(first.number, user, 'стойка', true), kits.set(first.number, user, 'стойка', true)]);
    expect(results.filter((result) => result?.changed)).toHaveLength(1);
    const second = await programs.create({ ...fields(), previousId: old.id, previousVersion: old.version, confirmArchive: true });
    const later = await registrations.bot(second.id, user, { mdgStatus: 'join', address: 'Второй адрес' });
    expect(later.number).not.toBe(first.number);
    const { rows } = await db.query('SELECT status, replaced_by_request_id FROM requests WHERE id = $1', [first.request!.id]);
    expect(rows[0]).toMatchObject({ status: 'Новая', replaced_by_request_id: null });
    expect(later.request).toBeNull();
    expect((await db.query('SELECT request_id FROM request_repeats ORDER BY id')).rows.map(r => r.request_id))
      .toEqual([first.request!.id, first.request!.id]);
    const snapshots = await db.query("SELECT answers->>'address' AS address FROM event_surveys ORDER BY submitted_at");
    expect(snapshots.rows.map((r) => r.address)).toEqual(['Первый адрес', 'Второй адрес']);
    expect(await programs.get(old.id)).toMatchObject({ archived: true, kitsIssued: 1 });
    expect(await programs.get(second.id)).toMatchObject({ kitsIssued: 0 });
    await kits.set(first.number, user, 'стойка', false);
    await expect(kits.set(first.number, user, 'стойка', true)).rejects.toMatchObject({ status: 409 });
    await expect(programs.remove(old.id, { version: old.version + 1, confirm: true })).rejects.toMatchObject({ status: 409 });
  });

  test('один снимок аудитории и одна часть при двух работниках', async () => {
    const programs = new EventPrograms(db);
    const registrations = new EventRegistrations(db);
    const campaign = await programs.create(fields());
    const calendar = new EventCalendar(db);
    const event = (await calendar.month(campaign.startDate.slice(0, 7), true, campaign.id))[0]!;
    const person = await seedUser(db, { id: '200', platform: 'max' });
    await registrations.bot(campaign.id, person, { mdgStatus: 'member' });
    const messages = new EventMessages(db, options);
    const message = await messages.save(event.id, null, { title: 'Материал', channel: 'max', content: { text: 'Текст' },
      audience: { scope: 'campaign', roles: ['participants'] } });
    expect(await messages.preview(message.id)).toMatchObject({ eligible: 1, error: null });
    await messages.schedule(message.id, { version: message.version, confirm: true }, true);
    const send: EventTransport = async () => ({ state: 'accepted', id: 'фиктивный' });
    const left = new EventWorker(db, send, options, logger);
    const right = new EventWorker(db, send, options, logger);
    await Promise.all([left.materialize(), right.materialize()]);
    const late = await seedUser(db, { id: '201', platform: 'max' });
    await registrations.bot(campaign.id, late, { mdgStatus: 'member' });
    const jobs = await Promise.all([left.claim(), right.claim()]);
    expect(jobs.filter(Boolean)).toHaveLength(1);
    expect(jobs.find(Boolean)?.address).toBe('200');
    await left.finish(jobs.find(Boolean)!, { state: 'accepted', id: 'фиктивный' });
    expect(await messages.journal(message.id, 0)).toHaveLength(1);
    expect(await messages.list({ event: event.id })).toMatchObject([{ accepted: 1, status: 'accepted' }]);
    expect(await programs.deletePreview(campaign.id)).toMatchObject({ everSent: true });
    expect(await left.claim()).toBeNull();
  });

  test('удаление сохраняет анкеты и оставляет обращения в работе', async () => {
    const programs = new EventPrograms(db);
    const events = createEventsApi(db);
    const legacy = () => events(new URL('http://localhost/api/v1/events/campaigns/legacy'), 'GET', maximum, undefined, 'тест');
    expect(await legacy()).toEqual({ current: true });
    const campaign = await programs.create(fields());
    const user = await seedUser(db, { id: '301', registered: false });
    const registration = await new EventRegistrations(db).bot(campaign.id, user, { mdgStatus: 'join', address: 'Первый адрес' });
    expect(await programs.deletePreview(campaign.id)).toMatchObject({ requests: 1, registered: 1, everIssued: false });
    await programs.remove(campaign.id, { version: campaign.version, confirm: true });
    const [request] = await new RequestsRepo(db).forDashboard();
    expect(request).toMatchObject({ id: registration.request!.id, status: 'Новая', event_program_deleted: true });
    expect((await db.query('SELECT id FROM event_surveys')).rowCount).toBe(1);
    expect(await programs.openRegistration()).toBeNull();
    expect(await legacy()).toEqual({ current: false });
    expect(await new EventKits(db).find(registration.number)).toBeNull();
  });

  test('подтверждённая связь платформ даёт одну регистрацию и один адрес MAX', async () => {
    const programs = new EventPrograms(db);
    const campaign = await programs.create(fields());
    const canonical = await seedUser(db, { id: '601', platform: 'telegram' });
    const alias = await seedUser(db, { id: '602', platform: 'max', registered: false });
    await linkEventIdentity(db, { alias: 'u' + alias, canonical: 'u' + canonical, confirm: true }, 'тест');
    const registrations = new EventRegistrations(db);
    const first = await registrations.bot(campaign.id, canonical, { mdgStatus: 'member' });
    const same = await registrations.bot(campaign.id, alias, { mdgStatus: 'member' });
    expect(same.number).toBe(first.number);
    const event = (await new EventCalendar(db).month(campaign.startDate.slice(0, 7), true, campaign.id))[0]!;
    const service = new EventMessages(db, options);
    const message = await service.save(event.id, null, { title: 'Материал', channel: 'max', content: { text: 'Текст' },
      audience: { scope: 'campaign', roles: ['participants'], include: ['u' + alias] } });
    expect(await service.preview(message.id)).toMatchObject({ eligible: 1, total: 1, recipients: [{ personRef: 'u' + canonical, address: '602' }] });
  });

  test('сокращение отклоняется целиком, сдвиг переводит расписание в черновик', async () => {
    const programs = new EventPrograms(db);
    const start = addEventDays(moscowDate(), 5);
    const campaign = await programs.create({ ...fields(start), durationDays: 2 });
    const calendar = new EventCalendar(db);
    const days = await calendar.month(start.slice(0, 7), true, campaign.id);
    const last = days[1] ?? (await calendar.month(addEventDays(start, 1).slice(0, 7), true, campaign.id))[0]!;
    await calendar.save(last.id, { ...last, title: 'Вечер' });
    await expect(programs.change(campaign.id, { ...campaign, durationDays: 1, registrationClose: start, confirm: true }))
      .rejects.toMatchObject({ status: 409 });
    const service = new EventMessages(db, options);
    const message = await service.save(last.id, null, { title: 'Материал', channel: 'max', content: { text: 'Текст' },
      audience: { scope: 'campaign', roles: ['participants'] } });
    const scheduled = await service.schedule(message.id, { version: message.version, confirm: true, at: start + 'T09:00' });
    const edited = await service.save(last.id, message.id, { ...scheduled, content: { ...scheduled.content, text: 'Исправлено' } });
    expect(edited).toMatchObject({ state: 'scheduled', scheduledAt: scheduled.scheduledAt });
    const newStart = addEventDays(start, 3);
    await programs.change(campaign.id, { ...campaign, startDate: newStart, shift: true, confirm: true });
    expect(await service.list({ event: last.id })).toMatchObject([{ state: 'draft', eventDate: addEventDays(last.date, 3) }]);
  });

  test('после неопределённого ответа повтор не создаёт отправку, а удаление блокируется', async () => {
    const programs = new EventPrograms(db);
    const campaign = await programs.create(fields());
    const event = (await new EventCalendar(db).month(campaign.startDate.slice(0, 7), true, campaign.id))[0]!;
    const user = await seedUser(db, { id: '555', platform: 'max' });
    await new EventRegistrations(db).bot(campaign.id, user, { mdgStatus: 'member' });
    const service = new EventMessages(db, options);
    const message = await service.save(event.id, null, { title: 'Материал', channel: 'max', content: { text: 'Текст' },
      audience: { scope: 'campaign', roles: ['participants'] } });
    await service.schedule(message.id, { version: message.version, confirm: true }, true);
    const worker = new EventWorker(db, async () => ({ state: 'unknown', code: 'fake_timeout' }), options, logger);
    await worker.tick();
    const [row] = await service.list({ event: event.id });
    expect(row).toMatchObject({ status: 'unknown', unknown: 1 });
    await expect(service.queueAction(message.id, { version: row!.version, confirm: true }, true)).rejects.toMatchObject({ status: 409 });
    expect(await worker.claim()).toBeNull();
    await expect(programs.remove(campaign.id, { version: 1, confirm: true })).rejects.toMatchObject({ status: 409 });
  });

  test('письмо приходит одному выбранному человеку с разрешением, служебный адрес не используется', async () => {
    const event = await new EventCalendar(db).save(null, { title: 'Самостоятельное событие', date: moscowDate() });
    const user = await seedUser(db, { id: '401' });
    const ref = 'u' + user;
    const configured = eventMessagingOptions({ EVENT_DELIVERY_ENABLED: '1', EVENT_EMAIL_MAX_BYTES: '100000' }, true, false);
    const service = new EventMessages(db, configured);
    const message = await service.save(event.id, null, { title: 'Материал', channel: 'email',
      content: { text: 'Материал встречи', subject: 'Тема письма' }, audience: { scope: 'manual', include: [ref] } });
    expect(await service.preview(message.id)).toMatchObject({ eligible: 0, recipients: [{ reason: 'Нет разрешённого адреса' }] });
    await service.email(ref, { email: 'person@example.test', consent: true, source: 'Тестовое согласие' }, 'стойка');
    await service.schedule(message.id, { version: message.version, confirm: true }, true);
    const destinations: string[] = [];
    const worker = new EventWorker(db, async (job) => {
      destinations.push(job.address);
      expect(job.payload).toMatchObject({ kind: 'email', subject: 'Тема письма' });
      return { state: 'accepted', id: 'smtp-fake' };
    }, configured, logger);
    await worker.tick();
    expect(destinations).toEqual(['person@example.test']);
    expect(await service.list({ event: event.id })).toMatchObject([{ accepted: 1, status: 'accepted' }]);
  });

  test('шаблон заполняет только пустой слот и изменения оригинала не меняют копию', async () => {
    const campaign = await new EventPrograms(db).create(fields());
    const templates = new EventTemplates(db);
    const form = { title: 'Участникам', channel: 'max', content: { text: 'Исходный материал' }, audience: { scope: 'campaign', roles: ['participants'] } };
    const template = await templates.save(form);
    const apply = { templateId: template.id, first: 1, last: 2, slot: 'participants', time: '07:00', offset: 0 };
    expect(await templates.apply(campaign.id, apply)).toMatchObject({ filled: 2, skipped: 0 });
    await templates.save({ ...form, version: template.version, content: { text: 'Обновлённый материал' } }, template.id);
    expect(await templates.apply(campaign.id, apply)).toMatchObject({ filled: 0, skipped: 2 });
    const list = await new EventMessages(db, options).list({ program: campaign.id });
    expect(list.every((message) => message.content.text === 'Исходный материал' && message.state === 'draft')).toBe(true);
  });

  test('явный перенос старой программы сохраняет успешную доставку и безопасно повторяется', async () => {
    const user = await seedUser(db, { id: '600' });
    const request = await new RequestsRepo(db).create(user, 'join_group');
    await db.query("INSERT INTO campaign_days (day,content) VALUES (1,'Старый материал')");
    await db.query("INSERT INTO broadcasts (key,body,finished_at) VALUES ('day:1','Старый материал',now())");
    await db.query("INSERT INTO deliveries (broadcast_key,user_id,status,sent_at) VALUES ('day:1',$1,'sent',now())", [user]);
    const input = { ...fields('2026-03-01'), id: randomUUID(), users: [user], requests: [request.id], days: [1] };
    expect(await importLegacyCampaign(db, input, false)).toMatchObject({ applied: false, conflicts: false, users: 1, days: 1 });
    expect(await importLegacyCampaign(db, input, true)).toMatchObject({ applied: true });
    expect(await importLegacyCampaign(db, input, true)).toMatchObject({ alreadyApplied: true });
    expect(await new EventPrograms(db).get(input.id)).toMatchObject({ archived: true, registered: 1 });
    expect(await new EventMessages(db, options).list({ program: input.id })).toMatchObject([{ state: 'started', accepted: 1 }]);
    expect(await new EventWorker(db, async () => { throw new Error('Внешняя отправка запрещена'); }, options, logger).claim()).toBeNull();
  });

  test('редакторы календаря не перетирают чужую карточку', async () => {
    const calendar = new EventCalendar(db);
    const first = await calendar.save(null, { title: 'Вечер', date: moscowDate() });
    const results = await Promise.allSettled([
      calendar.save(first.id, { ...first, description: 'Первый редактор' }),
      calendar.save(first.id, { ...first, description: 'Второй редактор' }),
    ]);
    expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((item) => item.status === 'rejected')).toHaveLength(1);
    expect(await calendar.get(first.id, true)).toMatchObject({ version: first.version + 1 });
  });

  test('массовое планирование возвращает причину для строки без времени', async () => {
    const event = await new EventCalendar(db).save(null, { title: 'Вечер', date: moscowDate() });
    const messages = new EventMessages(db, options);
    const make = async (title: string) => messages.save(event.id, null, { title, channel: 'max',
      content: { text: 'Тестовый черновик' }, audience: { scope: 'manual' } });
    const drafts = [await make('Первое'), await make('Второе'), await make('Третье')];
    const items = drafts.map((draft, index) => ({ id: draft.id, version: draft.version, confirm: true,
      ...(index !== 2 ? { at: addEventDays(moscowDate(), 1) + 'T09:00' } : {}) }));
    expect(await messages.batch({ items })).toMatchObject([{ ok: true }, { ok: true }, { ok: false }]);
    const result = await messages.list({ event: event.id });
    expect(result.filter((row) => row.state === 'scheduled')).toHaveLength(2);
    expect(result.find((row) => row.id === drafts[2]!.id)?.state).toBe('draft');
  });

  test('после ошибки PDF повторяется только файл, успех текста остаётся в журнале', async () => {
    const event = await new EventCalendar(db).save(null, { title: 'Вечер', date: moscowDate() });
    const user = await seedUser(db, { id: '925', platform: 'max' });
    const file = (await db.query<{ id: string }>(
      `INSERT INTO event_files (storage_key,filename,mime,byte_size,sha256,created_by)
       VALUES (gen_random_uuid(),'fixture.pdf','application/pdf',20,'fixture','тест') RETURNING id`,
    )).rows[0]!.id;
    await db.query('INSERT INTO calendar_event_files (event_id,file_id) VALUES ($1,$2)', [event.id, file]);
    const configured = { ...options, storage: 'тестовый транспорт' };
    const messages = new EventMessages(db, configured);
    const draft = await messages.save(event.id, null, { title: 'Сообщение', channel: 'max',
      content: { text: 'Тестовый текст', files: [file] }, audience: { scope: 'manual', include: ['u' + user] } });
    await messages.schedule(draft.id, { version: draft.version, confirm: true }, true);
    const worker = new EventWorker(db, async () => ({ state: 'accepted', id: 'условный' }), configured, logger);
    await worker.materialize();
    const text = (await worker.claim())!;
    expect(text.payload).toMatchObject({ kind: 'text' });
    await worker.finish(text, { state: 'accepted', id: 'text-ok' });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await db.query("UPDATE event_channel_throttle SET next_allowed_at = now() - interval '1 second'");
      await db.query("UPDATE event_delivery_parts SET next_attempt_at = now() WHERE state = 'pending'");
      const part = (await worker.claim())!;
      expect(part).toMatchObject({ attempts: attempt, payload: { kind: 'file', id: file } });
      await worker.finish(part, { state: 'retry', afterMs: 2000 });
    }
    const [row] = await messages.list({ event: event.id });
    expect(row).toMatchObject({ status: 'partial', accepted: 1, failed: 1 });
    await messages.queueAction(row!.id, { version: row!.version, confirm: true }, true);
    await db.query("UPDATE event_channel_throttle SET next_allowed_at = now() - interval '1 second'");
    const retry = (await worker.claim())!;
    expect(retry.payload).toMatchObject({ kind: 'file', id: file });
    await worker.finish(retry, { state: 'accepted', id: 'file-ok' });
    expect(await messages.journal(row!.id, 0)).toMatchObject([{ parts: [
      { state: 'accepted', providerId: 'text-ok', attempts: 1 }, { state: 'accepted', providerId: 'file-ok' },
    ] }]);
  });

  test('архивирование при захвате отменяет остаток, уже принятое сохраняется', async () => {
    const programs = new EventPrograms(db);
    const current = await programs.create(fields());
    const event = (await new EventCalendar(db).month(current.startDate.slice(0, 7), true, current.id))[0]!;
    const one = await seedUser(db, { id: '71', platform: 'max' });
    const two = await seedUser(db, { id: '72', platform: 'max' });
    const service = new EventMessages(db, options);
    const draft = await service.save(event.id, null, { title: 'Сообщение', channel: 'max',
      content: { text: 'Материал' }, audience: { scope: 'manual', include: ['u' + one, 'u' + two] } });
    await service.schedule(draft.id, { version: draft.version, confirm: true }, true);
    const worker = new EventWorker(db, async () => ({ state: 'accepted', id: 'фиктивный' }), options, logger);
    await worker.materialize();
    const job = (await worker.claim())!;
    const preview = (await programs.preview()).current!;
    expect(preview.cancelling).toBe(1);
    await programs.create({ ...fields(), previousId: current.id, previousVersion: current.version,
      cancelling: preview.cancelling, confirmArchive: true });
    await worker.finish(job, { state: 'accepted', id: 'архивная отправка' });
    expect(await worker.claim()).toBeNull();
    expect(await service.list({ event: event.id })).toMatchObject([{ accepted: 1, pending: 0, status: 'partial' }]);
  });

  test('запись включает дату закрытия целиком в Москве', async () => {
    const program = await new EventPrograms(db).create({
      ...fields('2027-03-01'), registrationOpen: '2027-02-01', registrationClose: '2027-03-05',
    });
    const programs = new EventPrograms(db);
    expect(await programs.openRegistration(new Date('2027-01-31T20:59:59Z'))).toBeNull();
    expect(await programs.openRegistration(new Date('2027-01-31T21:00:00Z'))).toMatchObject({ id: program.id, started: false });
    expect(await programs.openRegistration(new Date('2027-04-09T20:59:59Z'))).toMatchObject({ id: program.id, started: true });
    expect(await programs.openRegistration(new Date('2027-04-09T21:00:00Z'))).toBeNull();
    expect(addEventDays(program.startDate, 39)).toBe(program.endDate);
  });
});


describe('Подключение действующей кампании', () => {
  const schedule = { startDate: '2026-11-01', totalDays: 40, broadcastTime: '09:00', timezone: 'Europe/Moscow' };
  async function legacyUser() {
    const user = await seedUser(db, { id: '765', platform: 'max' });
    await db.query("UPDATE users SET registration_no=42, registered_at='2026-10-06', kit_issued_at='2026-10-20' WHERE id=$1", [user]);
    await db.query("INSERT INTO campaign_days(day,content) VALUES (1,'Материал участникам')");
    return user;
  }
  test('сохраняет текущую кампанию, номера и наборы, создаёт календарь без отправок и выдерживает повтор', async () => {
    await legacyUser();
    const preview = await currentLegacyPreview(db, schedule, '40 дней молитвы');
    const body = { key: randomUUID(), confirm: true, fields: preview.fields, fingerprint: preview.fingerprint };
    const result = await connectCurrentLegacy(db, schedule, body);
    expect(await new EventPrograms(db).get(result.id)).toMatchObject({ archived: false, registered: 1, kitsIssued: 1 });
    expect((await db.query('SELECT * FROM calendar_events')).rowCount).toBe(40);
    expect((await db.query('SELECT registration_no FROM event_registrations')).rows[0].registration_no).toBe(42);
    expect((await db.query("SELECT * FROM event_messages WHERE state='scheduled'")).rowCount).toBe(0);
    expect(await connectCurrentLegacy(db, schedule, body)).toEqual(result);
  });
  test('изменившаяся выдача после сверки не переносится по устаревшему подтверждению', async () => {
    const user = await legacyUser();
    const preview = await currentLegacyPreview(db, schedule, 'Кампания');
    await db.query('UPDATE users SET kit_issued_at=NULL WHERE id=$1', [user]);
    await expect(connectCurrentLegacy(db, schedule, { key: randomUUID(), confirm: true, fields: preview.fields, fingerprint: preview.fingerprint })).rejects.toMatchObject({ status: 409 });
    expect((await db.query('SELECT * FROM event_programs')).rowCount).toBe(0);
  });
  test('катализатор не может подключить кампанию, создание новой не обходит сохранение прежней', async () => {
    await legacyUser();
    const api = createEventsApi(db, options, { schedule, title: 'Кампания' });
    await expect(api(new URL('http://localhost/api/v1/events/campaigns/legacy/connect'), 'POST', catalyst, {}, 'тест')).rejects.toMatchObject({ status: 403 });
    await expect(api(new URL('http://localhost/api/v1/events/campaigns/create'), 'POST', maximum, fields(), 'тест')).rejects.toMatchObject({ status: 409 });
  });
});


describe('Ограниченный тест рассылки', () => {
  test('очередь отправляет только закреплённое сообщение и адрес, остальные остаются нетронутыми', async () => {
    const event = await new EventCalendar(db).save(null, { title: 'Тест', date: moscowDate() });
    const one = await seedUser(db, { id: '99001', platform: 'max' });
    const two = await seedUser(db, { id: '99002', platform: 'max' });
    const service = new EventMessages(db, options);
    const create = (person: number) => service.save(event.id, null, { title: 'Тест', channel: 'max', content: { text: 'Тест' }, audience: { scope: 'manual', roles: ['participants'], include: ['u' + person] } });
    const allowed = await create(one);
    const other = await create(two);
    await service.schedule(other.id, { version: other.version, confirm: true }, true);
    const unrestricted = new EventWorker(db, async () => ({ state: 'accepted', id: 'fake' }), options, logger);
    await unrestricted.materialize();
    const restricted = { ...options, testTarget: { message: allowed.id, person: 'u' + one, address: '99001' } };
    const api = new EventMessages(db, restricted);
    expect((await api.preview(allowed.id)).recipients).toMatchObject([{ personRef: 'u' + one, address: '99001' }]);
    expect((await api.preview(allowed.id)).total).toBe(1);
    expect((await api.preview(other.id)).error).toContain('Тестовый режим');
    const broadened = await service.save(event.id, allowed.id, { ...allowed, version: allowed.version, audience: { ...allowed.audience, include: ['u' + one, 'u' + two] } });
    await expect(api.schedule(allowed.id, { version: broadened.version, confirm: true }, true)).rejects.toMatchObject({ status: 403 });
    const restored = await service.save(event.id, allowed.id, { ...allowed, version: broadened.version });
    allowed.version = restored.version;
    await api.schedule(allowed.id, { version: allowed.version, confirm: true }, true);
    const calls: string[] = [];
    const worker = new EventWorker(db, async (job) => { calls.push(job.address); return { state: 'accepted', id: 'fake' }; }, restricted, logger);
    await worker.tick();
    await worker.tick();
    expect(calls).toEqual(['99001']);
    expect((await service.list({ event: event.id })).find(m => m.id === other.id)?.pending).toBe(1);
    const invalid = eventMessagingOptions({ EVENT_DELIVERY_ENABLED: '1', EVENT_DELIVERY_TEST_TARGET: '' }, false, true);
    expect(invalid.testTarget).toBeNull();
    expect(await new EventWorker(db, async () => { throw new Error('Не должен вызываться'); }, invalid, logger).claim()).toBeNull();
  });
});

test('аннулированная заявка возвращается только в той же кампании, исполненная сохраняется', async () => {
  const user = await seedUser(db, { id: '880', platform: 'max' });
  const programs = new EventPrograms(db);
  const registration = new EventRegistrations(db);
  const old = await programs.create(fields());
  const first = await registration.bot(old.id, user, { mdgStatus: 'join' });
  const id = first.request!.id;
  const cancel = () => db.query("UPDATE requests SET status='Аннулирована', cancel_reason='Нет ответа', responsible='Координатор' WHERE id=$1", [id]);
  await cancel();
  await registration.bot(old.id, user, { mdgStatus: 'join' });
  expect((await db.query('SELECT id,status,responsible,cancel_reason FROM requests')).rows)
    .toEqual([{ id, status: 'В работе', responsible: 'Координатор', cancel_reason: null }]);
  expect((await db.query('SELECT previous_reason FROM request_repeats')).rows[0].previous_reason).toBe('Нет ответа');
  await cancel();
  const next = await programs.create({ ...fields(), previousId: old.id, previousVersion: old.version, confirmArchive: true });
  const second = await registration.bot(next.id, user, { mdgStatus: 'join' });
  expect(second.request!.id).not.toBe(id);
  await db.query("UPDATE requests SET status='Исполнена' WHERE id=$1", [second.request!.id]);
  const third = await registration.bot(next.id, user, { mdgStatus: 'join' });
  expect(third.request!.id).not.toBe(second.request!.id);
  expect((await db.query('SELECT status FROM requests ORDER BY id')).rows.map(r=>r.status))
    .toEqual(['Аннулирована', 'Исполнена', 'Новая']);
});

test('одновременные обращения создают один подбор, остальные записываются в историю', async () => {
  const user = await seedUser(db, { id: '881', platform: 'max' });
  const reg = new EventRegistrations(db);
  await Promise.all([reg.joinFromMenu(user), reg.joinFromMenu(user), reg.joinFromMenu(user)]);
  expect((await db.query('SELECT id FROM requests')).rowCount).toBe(1);
  expect((await db.query("SELECT id FROM audit_log WHERE action='request.repeat'")).rowCount).toBe(2);
});
