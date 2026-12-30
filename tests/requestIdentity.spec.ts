import { composeService, engine } from '../src/home-groups/composition.js';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { EventRegistrations } from '../src/home-groups/events/registrations.js';
import { IdentityConflict } from '../src/home-groups/events/requestIdentity.js';
import { RequestsRepo } from '../src/db/repos/requests.repo.js';
import { seedUser, setupTestDb, truncateAll } from './helpers/testDb.js';

let db: Pool;
let service: EventRegistrations;
beforeAll(async () => { db = await setupTestDb(); service = new EventRegistrations(db); });
afterAll(async () => { await db.end(); });
beforeEach(async () => { await truncateAll(db); });

const input = { type: 'join_group', status: 'Новая', fio: 'Семёнова Анна', phone: '+79001111111' } as const;
const details = { ...input, fio: 'Семёнов Андрей' };
const createCard = async (fio: string, phone: string = input.phone) => {
  const { rows } = await db.query('INSERT INTO persons(full_name,phone,age,address) VALUES ($1,$2,$3,$4) RETURNING id',
    [fio, phone, '35-50', 'Первоначальный адрес']);
  return rows[0].id as number;
};
async function challenge(attempt: Promise<unknown>) {
  try { await attempt; } catch (err) {
    if (err instanceof IdentityConflict) return err.review;
    throw err;
  }
  throw new Error('Ожидался запрос сверки');
}

test('совпали ФИО и телефон, порядок слов, регистр и формат номера не важны. Данные профиля сохраняются', async () => {
  const uid = await seedUser(db, { id: '1', fio: '  анна СЕМЕНОВА ', phone: '8 (900) 111-11-11' });
  await db.query("UPDATE users SET address_raw='Старая улица', age='40-50' WHERE id=$1", [uid]);
  await service.dashboardRequest({ ...input, street: 'Новая улица', age: '30-45' });
  const all = await new RequestsRepo(db).forDashboard();
  expect(all).toHaveLength(1);
  expect(all[0]).toMatchObject({ user_id: uid, address: 'Старая улица', age: '40-50', profile_review: true,
    raw: { fio: input.fio, address: 'Новая улица', age: '30-45' } });
  expect((await db.query('SELECT id FROM persons')).rowCount).toBe(0);
});

test('общий телефон — оба кандидата без полных контактов, выбор одного не меняет ведущего или его состав', async () => {
  const p = await createCard(input.fio);
  const other = await createCard(details.fio);
  await db.query(`INSERT INTO groups(leader,district,direction_id,status,source,leader_person_id)
    VALUES ($1,'Приморский',group_direction_id('очно'),'Функционирует','ui',$2)`, [details.fio,other]);
  await db.query('INSERT INTO group_members(group_id,person_id) SELECT id,$1 FROM groups', [p]);
  const review = await challenge(service.dashboardRequest(input));
  expect(review.candidates).toHaveLength(2);
  expect(JSON.stringify(review)).not.toContain(input.phone);
  expect((await db.query('SELECT id FROM requests')).rowCount).toBe(0);
  await service.dashboardRequest(input, { version: review.version, choice: 'p' + p });
  expect((await db.query('SELECT person_id FROM requests')).rows).toEqual([{ person_id: p }]);
  expect((await db.query('SELECT leader_person_id FROM groups')).rows).toEqual([{ leader_person_id: other }]);
  expect((await db.query('SELECT person_id FROM group_members')).rows).toEqual([{ person_id: p }]);
  expect((await db.query('SELECT id FROM persons')).rowCount).toBe(2);
});

test('решение повторно сверяется, нельзя подменить карточку, изменить ввод или выбрать архивную', async () => {
  const p = await createCard(details.fio);
  const unrelated = await createCard('Другой Человек', '+79999999999');
  const { version } = await challenge(service.dashboardRequest(input));
  await challenge(service.dashboardRequest(input, { version, choice: 'p' + unrelated }));
  await challenge(service.dashboardRequest({ ...input, fio: 'Ещё Другой' }, { version, choice: 'p' + p }));
  await db.query('UPDATE persons SET archived_at=now() WHERE id=$1', [p]);
  await expect(service.dashboardRequest(input, { version, choice: 'p' + p })).rejects.toMatchObject({ status: 409 });
  expect((await db.query('SELECT id FROM requests')).rowCount).toBe(0);
});

test('новый номер при том же имени требует выбора. После подтверждения прежние контакты и профиль сохраняются', async () => {
  const p = await createCard(input.fio, '+79001112233');
  const form = { fio: input.fio, phone: input.phone, address: 'Новый адрес', age: '25-35' };
  const reg = { source: 'manual', actor: 'desk', form, intent: 'join', expectedCampaign: null, submissionKey: randomUUID() } as const;
  const review = await challenge(service.intake(reg));
  expect(review.candidates[0]).toMatchObject({ ref: 'p'+p, nameMatch: true, phoneMatch: false });
  const decision = { version: review.version, choice: 'p'+p };
  await service.intake({ ...reg, decision });
  await service.intake({ ...reg, decision });
  expect((await db.query('SELECT phone,age,address FROM persons')).rows).toEqual([
    { phone: '+79001112233', age: '35-50', address: 'Первоначальный адрес' },
  ]);
  expect((await db.query('SELECT intake_snapshot FROM requests')).rows).toEqual([{ intake_snapshot: form }]);
  expect((await db.query('SELECT id FROM users')).rowCount).toBe(0);
  expect((await db.query('SELECT after FROM audit_log')).rows[0].after.identityChoice).toBe('p'+p);
});

test('однофамильцы — отдельную карточку можно создать только явно', async () => {
  await createCard(input.fio, '+79001112233');
  const review = await challenge(service.dashboardRequest(input));
  await service.dashboardRequest(input, { choice: 'new', version: review.version });
  expect((await db.query('SELECT phone FROM persons ORDER BY id')).rows).toEqual([{ phone: '+79001112233' },{ phone: input.phone }]);
});

test('при одновременной отправке с двух форм всегда создаётся только один человек', async () => {
  await Promise.all([
    service.dashboardRequest(input),
    service.intake({ source: 'manual', actor: 'desk', form: { fio: input.fio, phone: '89001111111' },
      intent: 'join', expectedCampaign: null, submissionKey: randomUUID() }),
  ]);
  expect((await db.query('SELECT id FROM persons UNION ALL SELECT id FROM users')).rowCount).toBe(1);
  expect((await db.query('SELECT DISTINCT person_id,user_id FROM requests')).rowCount).toBe(1);
});

test('бот не получает кандидатов и не присваивает другого человека по номеру из анкеты', async () => {
  const id = await seedUser(db, { id: '1', phone: '+79998887766' });
  const p = await createCard(input.fio);
  await expect(service.intake({ source: 'bot', userId: id, draft: { fio: input.fio,phone: input.phone },
    intent: 'join', expectedCampaign: null, submissionKey: randomUUID() })).rejects.toMatchObject({ status: 409 });
  expect((await db.query('SELECT id FROM requests')).rowCount).toBe(0);
  expect((await db.query('SELECT id,archived_at FROM persons')).rows).toEqual([{ id: p, archived_at: null }]);
});

test('прямой импорт не присоединяет родственника к первой попавшейся карточке с общим телефоном', async () => {
  const p = await createCard(input.fio);
  await db.query("INSERT INTO requests(type,status,origin,fio,phone) VALUES ('join_group','Новая','таблица',$1,$2)",
    [details.fio, details.phone]);
  expect((await db.query('SELECT person_id FROM requests')).rows[0].person_id).not.toBe(p);
  expect((await db.query('SELECT full_name FROM persons WHERE id=$1', [p])).rows[0].full_name).toBe(input.fio);
});


test('бот запрашивает сверку на первой регистрации с новым номером и известным ФИО', async () => {
  const id = await seedUser(db, { id: '1', phone: '+79998887766', registered: false });
  await createCard(input.fio, '+79003333333');
  await expect(service.intake({ source: 'bot', userId: id, draft: { fio: input.fio, phone: input.phone },
    intent: 'join', expectedCampaign: null, submissionKey: randomUUID() })).rejects.toMatchObject({ status: 409 });
  expect((await db.query('SELECT id FROM requests')).rowCount).toBe(0);
});

test('повторное обращение через создание заявки сохраняет оба комментария и не создаёт дубль', async () => {
  const first = await service.dashboardRequest({ ...input, note: 'Первый', extra: 'А', responsible: 'Координатор' });
  const second = await service.submitDashboardRequest({ ...input, note: 'Второй', extra: 'Б' }, undefined, 'оператор');
  expect(second).toEqual({ id: first, repeated: true });
  const { requests } = await composeService(db, engine, { defaultCapacity: 10, ttlMs: 0 }).views();
  expect(requests.items).toHaveLength(1);
  expect(requests.items[0]?.appealNumber).toBe(2);
  expect(requests.items[0]?.log.map(entry => entry.text)).toContain('Повторное обращение (координатор)');
  expect((await db.query('SELECT note,extra,responsible FROM requests')).rows)
    .toEqual([{note:'Первый\nВторой', extra:'А\nБ', responsible:'Координатор'}]);
});
