import { EventRegistrations } from '../src/home-groups/events/registrations.js';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { AuditRepo } from '../src/db/repos/audit.repo.js';
import { RequestsRepo, type RequestWithUser } from '../src/db/repos/requests.repo.js';
import { UsersRepo } from '../src/db/repos/users.repo.js';
import { createRegistrar } from '../src/home-groups/registration.js';
import { createRecordCreator } from '../src/home-groups/create.js';
import { GroupsRepo } from '../src/db/repos/groups.repo.js';
import { randomUUID } from 'node:crypto';
import { createKitCampaign } from './helpers/kitCampaign.js';
import { seedUser, setupTestDb, truncateAll } from './helpers/testDb.js';

let db: Pool;
beforeAll(async () => { db = await setupTestDb(); });
afterAll(async () => { await db.end(); });
beforeEach(async () => { await truncateAll(db); });

const notified: RequestWithUser[] = [];
beforeEach(() => { notified.length = 0; });

const registrar = () => createRegistrar({
  users: new UsersRepo(db), requests: new RequestsRepo(db), audit: new AuditRepo(db),
  notify: async (r) => { notified.push(r); },
});

describe('регистрация участника в «Домашних группах»', () => {
  test('участник заводится, а ответ про Малую группу создаёт заявку origin=ui и уведомляет служителя', async () => {
    const out = await registrar().register({ fields: { fio: 'Иван Петров', phone: '+7 911 000-11-22', mdgStatus: 'join', church: 'Миссия' } }, 'p_ivanova');
    expect(out).toMatchObject({ ok: true });
    if (!out.ok) throw new Error('нет результата');
    const { rows: users } = await db.query('SELECT full_name, registered_by, registration_no FROM users WHERE id=$1', [out.id]);
    expect(users[0]).toMatchObject({ full_name: 'Иван Петров', registered_by: 'p_ivanova' });
    expect(out.registrationNo).toBe(users[0].registration_no);
    const { rows: reqs } = await db.query('SELECT type, origin, user_id FROM requests');
    expect(reqs).toEqual([{ type: 'join_group', origin: 'ui', user_id: out.id }]);
    expect(notified.map((r) => r.id)).toEqual([expect.any(Number)]);
  });

  test('удобное время и улица с домом сохраняются в регистрацию и сразу видны в заявке, по ним идёт подбор', async () => {
    const out = await registrar().register({
      fields: { fio: 'Иван Петров', phone: '+7 911 000-11-22', mdgStatus: 'join', schedule: 'среда вечером', address: 'ул. Есенина, 1' },
    }, 'p_ivanova');
    if (!out.ok) throw new Error('регистрация не прошла');
    const { rows: users } = await db.query('SELECT schedule_raw, address_raw FROM users WHERE id=$1', [out.id]);
    expect(users[0]).toEqual({ schedule_raw: 'среда вечером', address_raw: 'ул. Есенина, 1' });
    // Заявка своих копий не держит: время и адрес читаются из регистрации, как у анкеты бота.
    const request = (await new RequestsRepo(db).forDashboard()).find((r) => r.user_id === out.id);
    expect(request).toMatchObject({ schedule: 'среда вечером', address: 'ул. Есенина, 1' });
  });

  test('удобные дни и время галочками, хобби, профессия и семья сохраняются в регистрацию', async () => {
    const out = await registrar().register({
      fields: { fio: 'Иван Петров', phone: '+7 911 000-11-22', mdgStatus: 'join', days: 'сб', time: 'утро', hobby: 'футбол', profession: 'инженер', family: 'холост' },
    }, 'a');
    if (!out.ok) throw new Error('регистрация не прошла');
    const { rows } = await db.query('SELECT schedule_raw, hobby, profession, family_status FROM users WHERE id=$1', [out.id]);
    expect(rows[0]).toEqual({ schedule_raw: 'сб утром', hobby: 'футбол', profession: 'инженер', family_status: 'холост' });
  });

  test('без ответа про Малую группу заявки нет и уведомления нет', async () => {
    const out = await registrar().register({ fields: { fio: 'Иван Петров', phone: '+7 911 000-11-22' } }, 'a');
    expect(out.ok).toBe(true);
    expect((await db.query('SELECT 1 FROM requests')).rowCount).toBe(0);
    expect(notified).toHaveLength(0);
  });

  test('в журнал попадают номер регистрации и заявка, но не имя и телефон', async () => {
    const out = await registrar().register({ fields: { fio: 'Иван Петров', phone: '+7 911 000-11-22', mdgStatus: 'open' } }, 'a');
    expect(out.ok).toBe(true);
    const { rows } = await db.query("SELECT actor, after::text AS after FROM audit_log WHERE action='registration.create'");
    expect(rows).toHaveLength(1);
    expect(rows[0].actor).toBe('a');
    // Телефон ищем целиком, а не «911»: номер заявки в журнале растёт от прогона к прогону и сам бывает 911.
    expect(rows[0].after).not.toMatch(/Иван|Петров|9110001122|000-11-22/);
  });

  test.each([
    [null], ['текст'], [{}], [{ fields: { phone: '+7 911 000-11-22' } }], [{ fields: { fio: 'Иван' } }],
    [{ fields: { fio: 'Иван', phone: '+7 911 000-11-22', mdgStatus: 'чепуха' } }],
  ])('неверное тело %j отклоняется без записи в базу', async (body) => {
    expect(await registrar().register(body, 'a')).toMatchObject({ ok: false, error: 'bad_request' });
    expect((await db.query('SELECT 1 FROM users')).rowCount).toBe(0);
  });

  test('QR и данные карточки отдаются по номеру участника, для чужого номера — null', async () => {
    const r = registrar();
    const out = await r.register({ fields: { fio: 'Иван Петров', phone: '+7 911 000-11-22' } }, 'a');
    if (!out.ok) throw new Error('нет результата');
    const png = await r.qr(out.id);
    expect(png?.subarray(1, 4).toString()).toBe('PNG');
    expect(await r.card(out.id)).toMatchObject({ registrationNo: out.registrationNo, fullName: 'Иван Петров' });
    expect(await r.qr(999999)).toBeNull();
    expect(await r.card(999999)).toBeNull();
  });
});

describe('заявка из «+ Создать» уведомляет служителя', () => {
  const creator = (extra: { notify?: (r: RequestWithUser) => Promise<void> }) => createRecordCreator({
    requests: new RequestsRepo(db), groups: new GroupsRepo(db), audit: new AuditRepo(db), ...extra,
  });

  test('созданная заявка уходит в уведомление ровно один раз', async () => {
    const out = await creator({ notify: async (r) => { notified.push(r); } }).request(
      { fields: { fio: 'Анна Смирнова', type: 'join_group', status: 'Новая' } }, 'a');
    expect(out).toMatchObject({ ok: true });
    if (!out.ok) throw new Error('нет результата');
    expect(notified.map((r) => r.id)).toEqual([out.id]);
  });

  test('без уведомителя заявка заводится молча', async () => {
    const out = await creator({}).request({ fields: { fio: 'Анна Смирнова', type: 'join_group', status: 'Новая' } }, 'a');
    expect(out.ok).toBe(true);
  });

  test('адрес, удобные дни и время, хобби, профессия и семья — у человека заявки (его карточки) и видны подбору', async () => {
    const out = await creator({}).request({ fields: {
      fio: 'Анна Смирнова', type: 'join_group', status: 'Новая',
      address: 'Савушкина 5', days: 'ср,пн', time: 'вечер', hobby: 'хор', profession: 'врач', family: 'замужем, двое детей',
    } }, 'a');
    if (!out.ok) throw new Error(out.message);
    const { rows } = await db.query('SELECT manual_street, manual_schedule, hobby, profession, family_status FROM requests WHERE id = $1', [out.id]);
    expect(rows[0]).toEqual({
      manual_street: 'Савушкина 5', manual_schedule: 'пн, ср вечером', hobby: 'хор', profession: 'врач', family_status: 'замужем, двое детей',
    });
    // Форма — снимок «как пришла»; заявка получила человека (карточку), и данные живут у него (миграция 057).
    const card = (await db.query('SELECT p.full_name, p.address, p.schedule, p.hobby FROM requests r JOIN persons p ON p.id = r.person_id WHERE r.id = $1', [out.id])).rows[0];
    expect(card).toEqual({ full_name: 'Анна Смирнова', address: 'Савушкина 5', schedule: 'пн, ср вечером', hobby: 'хор' });
    // Подбор и карточка читают данные человека — те же, что правит «Править данные».
    const request = (await new RequestsRepo(db).forDashboard()).find((r) => r.id === out.id);
    expect(request).toMatchObject({ address: 'Савушкина 5', schedule: 'пн, ср вечером', hobby: 'хор', profession: 'врач', family: 'замужем, двое детей' });
  });

  test('неверная форма не создаёт заявку и никого не уведомляет', async () => {
    const out = await creator({ notify: async (r) => { notified.push(r); } }).request({ fields: { fio: 'Анна' } }, 'a');
    expect(out.ok).toBe(false);
    expect(notified).toHaveLength(0);
  });
});

describe('круглогодичная стойка', () => {
  const desk = () => createRegistrar({
    db, users: new UsersRepo(db), requests: new RequestsRepo(db), audit: new AuditRepo(db),
    notify: async (r) => { notified.push(r); },
  });
  const fields = { fio: 'Тестовый Участник', phone: '+79000009999', mdgStatus: 'join' };

  test('повтор после ошибки сети не создаёт второго человека, заявки и уведомления', async () => {
    const body = { fields: { ...fields, submissionKey: randomUUID() } };
    const results = await Promise.all([desk().register(body, 'desk'), desk().register(body, 'desk')]);
    expect(results[0]).toEqual(results[1]);
    expect(results[0]).toEqual({ ok: true, id: expect.any(Number) });
    expect(notified).toHaveLength(1);
    expect((await db.query('SELECT intake_intent, event_program_id FROM requests')).rows)
      .toEqual([{ intake_intent: 'join', event_program_id: null }]);
    expect(await new UsersRepo(db).listRegistered()).toMatchObject([{ full_name: fields.fio, registration_no: null }]);
    expect((await db.query('SELECT id FROM event_registrations')).rowCount).toBe(0);
    expect((await db.query("SELECT id FROM audit_log WHERE action = 'registration.create'")).rowCount).toBe(1);
  });

  test('при смене условий требуется повторное подтверждение, разные намерения сохраняются с единым номером', async () => {
    const campaign = await createKitCampaign(db);
    const first = { ...fields, submissionKey: randomUUID() };
    expect(await desk().register({ fields: first }, 'desk')).toMatchObject({ ok: false, error: 'conflict' });
    expect((await db.query('SELECT id FROM users')).rowCount).toBe(0);
    const joined = await desk().register({ fields: { ...first, campaignId: campaign.id } }, 'desk');
    const lead = await desk().register({ fields: {
      ...fields, mdgStatus: 'facilitate', campaignId: campaign.id, submissionKey: randomUUID(),
    } }, 'desk');
    expect(joined).toMatchObject({ ok: true, registrationNo: expect.any(Number), campaign: { id: campaign.id } });
    expect(lead).toEqual(joined);
    expect((await db.query('SELECT intake_intent FROM requests WHERE event_program_id = $1 ORDER BY id', [campaign.id])).rows)
      .toEqual([{ intake_intent: 'join' }, { intake_intent: 'lead' }]);
    expect((await db.query('SELECT id FROM event_registrations')).rowCount).toBe(1);
    expect(notified).toHaveLength(2);
  });

  test('карточка человека сохраняет свой идентификатор, а одноимённый номер пользователя не раскрывает его данные', async () => {
    const campaign = await createKitCampaign(db);
    const unrelated = await seedUser(db, { id: '99', church: 'Другая церковь' });
    await db.query('INSERT INTO persons (id, full_name, phone) VALUES ($1,$2,$3)', [unrelated, fields.fio, fields.phone]);
    const out = await desk().register({ fields: { ...fields, campaignId: campaign.id, submissionKey: randomUUID() } }, 'desk');
    if (!out.ok || !out.registrationNo) throw new Error('нет номера');
    expect((await db.query('SELECT person_id, user_id FROM requests')).rows).toEqual([{ person_id: unrelated, user_id: null }]);
    expect(await desk().card(out.id, out.registrationNo)).toMatchObject({ fullName: fields.fio, church: null });
    expect((await db.query('SELECT id FROM users')).rowCount).toBe(1);
    expect(await desk().register({ fields: { ...fields, fio: 'Другой человек', campaignId: campaign.id } }, 'desk'))
      .toMatchObject({ ok: false, error: 'conflict' });
  });
});

test('ручная заявка из портала даёт одно участие при нескольких обращениях', async () => {
  const campaign = await createKitCampaign(db);
  const service = new EventRegistrations(db);
  const person = { fio: 'Тестовая Анна', phone: '+79001234567', status: 'Новая' as const };
  await service.dashboardRequest({ ...person, type: 'join_group' });
  await service.dashboardRequest({ ...person, type: 'lead_group' });
  await service.dashboardRequest({ ...person, type: 'question' });
  const result = await db.query(
    'SELECT event_registration_id FROM requests WHERE event_program_id=$1', [campaign.id],
  );
  expect(result.rowCount).toBe(2);
  expect(new Set(result.rows.map(row => row.event_registration_id)).size).toBe(1);
  expect((await db.query('SELECT id FROM event_registrations')).rowCount).toBe(1);
});
