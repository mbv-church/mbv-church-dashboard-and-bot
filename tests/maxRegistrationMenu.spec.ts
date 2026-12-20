import { signedMaxPhone } from '../src/adapters/max.adapter.js';
import { createHmac, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { Router } from '../src/core/router.js';
import { hasStreet, maxMenuAllowed } from '../src/core/maxRegistrationMenu.js';
import { CB } from '../src/core/texts.js';
import type { PlatformName, Platform, UpdateCtx } from '../src/core/platform.js';
import { createDeps } from '../src/deps.js';
import { EventPrograms } from '../src/home-groups/events/programs.js';
import { addEventDays, moscowDate } from '../src/home-groups/events/contracts.js';
import { FakePlatform } from './helpers/fakePlatform.js';
import { campaignGroupMembership } from '../src/home-groups/events/membership.js';
import { seedUser, setupTestDb, truncateAll } from './helpers/testDb.js';

let db: Pool;
let max: FakePlatform;
let telegram: FakePlatform;
const account = '101';
const chatId = '9901';
const context = (id = account): UpdateCtx => ({
  platform: 'max', platformUserId: id, chatId,
  maxEvent: { key: randomUUID(), privateChat: true },
});

beforeAll(async () => { db = await setupTestDb(); });
afterAll(async () => { await db?.end(); });
beforeEach(async () => {
  await truncateAll(db);
  max = new FakePlatform('max');
  telegram = new FakePlatform('telegram');
});

function makeRouter(submit = false, audience = 'max:' + account, surveyPilot = account) {
  return new Router(createDeps({
    db, platforms: new Map<PlatformName, Platform>([['max', max], ['telegram', telegram]]),
    admins: new Map([['telegram', ['700']]]), extraQuestions: 'off', broadcastRate: 1000,
    schedule: { startDate: '2026-11-01', totalDays: 40, broadcastTime: '07:00', timezone: 'Europe/Moscow' },
  }), { maxMenuAudience: audience, maxMenuSubmissions: submit, surveyPilot, surveyOrigin: 'https://groups.example.org' });
}

test.each([account, '999', '', 'all'])('QR через MAX, профиль %s', async (pilot) => {
  const router = makeRouter(true, 'all', pilot);
  await router.handle({kind:'start',ctx:context(),payload:'webjoin'});
  if (pilot === account) {
    await tap(router,formData(CB.consentYes));
    await router.handle({ kind: 'contact', ctx: context(), phone: '79001234567', isOwn: true, verifiedMaxPhone: true });
    expect(max.sent.at(-1)?.buttons?.flat()[0]).toMatchObject({kind:'url',url:expect.stringContaining('/group-form/join#web')});
  } else expect(max.sent.at(-1)?.text).toContain('только участникам проверки');
  expect((await db.query('SELECT 1 FROM requests')).rowCount).toBe(0);
  expect(telegram.sent).toHaveLength(0);
});

function tap(router: Router, data: string) {
  return router.handle({ kind: 'callback', ctx: context(), data, callbackId: randomUUID() });
}

function formData(data: string) {
  const button = max.sent.at(-1)?.buttons?.flat().find((b) => b.kind === 'callback' && b.data.endsWith(':' + data));
  if (button?.kind !== 'callback') throw new Error('Кнопка не найдена: ' + data);
  return button.data;
}

test('пилот проверяет MAX ID в личном диалоге, не ID чата и не Telegram', () => {
  expect(maxMenuAllowed('off', context())).toBe(false);
  expect(maxMenuAllowed(chatId, context())).toBe(false);
  expect(maxMenuAllowed(account, context())).toBe(true);
  expect(maxMenuAllowed('all', { ...context(), platform: 'telegram' })).toBe(false);
  expect(maxMenuAllowed('all', { ...context(), maxEvent: { key: '1', privateChat: false } })).toBe(false);
});

test('запуск молчит, повтор события после перезапуска не дублирует ответ, просмотр без записей и оповещений', async () => {
  const router = makeRouter();
  expect(max.sent).toHaveLength(0);
  const command = { kind: 'text' as const, text: '/menu', ctx: context() };
  await router.handle(command);
  await makeRouter().handle(command);
  expect(max.sent).toHaveLength(1);
  expect(max.sent[0]?.buttons?.flat().map((b) => b.text)).toEqual(['Домашние группы']);
  await tap(router, 'max-menu:groups');
  await tap(router, 'max-menu:match');
  expect(formData(CB.consentYes)).toContain('max-menu:form:');
  await tap(router, 'max-menu:home');
  await tap(router, 'max-menu:steps');
  expect(max.sent.at(-1)?.text).toContain('недоступен');
  await tap(router, 'menu:lead');
  expect(max.sent.at(-1)?.text).toContain('прежней анкеты');
  expect(max.sent.every((m) => m.chatId === chatId)).toBe(true);
  expect(telegram.sent).toHaveLength(0);
  for (const table of ['event_registrations', 'requests', 'max_menu_sessions', 'event_message_runs']) {
    expect((await db.query('SELECT 1 FROM ' + table)).rowCount).toBe(0);
  }
});

test('вход без команды по ссылке, приветствию и при опечатке не создаёт заявок', async () => {
  const router = makeRouter();
  const link = { kind: 'start' as const, payload: 'menu', ctx: context() };
  await router.handle(link);
  await router.handle(link);
  expect(max.sent).toHaveLength(1);
  for (const text of ['Здравствуйте!', 'меню', '/mneu']) {
    const msg = { kind: 'text' as const, text, ctx: context() };
    await router.handle(msg);
    await router.handle(msg);
    expect(formData('groups')).toBe('max-menu:groups');
  }
  expect(max.sent).toHaveLength(4);
  await tap(router, 'max-menu:groups');
  expect(max.sent.at(-1)?.buttons?.flat().map(b => b.text)).toContain('Главное меню');
  await tap(router, formData('home'));
  expect(formData('groups')).toBe('max-menu:groups');
  await router.handle({ kind: 'text', text: '/whoami', ctx: context() });
  expect(max.sent.at(-1)?.text).toContain('Ваш id');
  await router.handle({ kind: 'text', text: 'меню', ctx: context('102') });
  expect(max.sent.at(-1)?.buttons?.flat().some(b => b.kind === 'callback' && b.data.startsWith('max-menu:'))).toBeFalsy();
  expect((await db.query('SELECT 1 FROM requests')).rowCount).toBe(0);
  expect(telegram.sent).toHaveLength(0);
});

test('права перепроверяются на старой кнопке после отключения сотрудника', async () => {
  const router = makeRouter();
  await router.handle({ kind: 'start', ctx: context() });
  await db.query(`INSERT INTO staff (login, full_name, role, created_by, user_id)
    SELECT 'test', 'Тест', 'admin', 'test', id FROM users WHERE platform_user_id = $1`, [account]);
  await tap(router, 'max-menu:steps');
  expect(max.sent.at(-1)?.buttons?.flat().map((b) => b.text)).toContain('Шаг 4 · Благовестие');
  await db.query('UPDATE staff SET active = false');
  await tap(router, 'max-menu:step:0');
  expect(max.sent.at(-1)?.text).toContain('недоступен');
  expect(telegram.sent).toHaveLength(0);
});

test.each([false, true])('открытие малой группы, ранняя запись открыта = %s', async (open) => {
  if (open) {
    const today = moscowDate();
    await new EventPrograms(db).create({
      key: randomUUID(), title: 'Будущая программа', startDate: addEventDays(today, 1),
      registrationOpen: today, previousId: null, previousVersion: null,
    });
  }
  const router = makeRouter(true);
  const say = (text: string) => router.handle({ kind: 'text', text, ctx: context() });
  await tap(router, 'max-menu:known');
  expect(max.sent.at(-1)?.buttons?.flat().slice(0,2).map(b=>b.text)).toEqual(['Подобрать группу','Открыть малую группу']);
  await tap(router, 'max-menu:open');
  await tap(router, formData(CB.consentYes));
  await router.handle({ kind: 'contact', ctx: context(), phone: '79001234567', isOwn: true, verifiedMaxPhone: true });
  await say('Тестов Тест Тестович');
  await say('ул. Рылеева');
  await tap(router, formData('age:2'));
  expect(max.sent.at(-1)?.text).not.toContain('вне кампании');
  const confirm = formData(CB.confirm);
  expect(telegram.sent).toHaveLength(0);
  await tap(router, confirm);
  expect(max.sent.at(-1)?.text).toContain('позвонит координатор');
  expect(max.sent.at(-1)?.buttons?.[0]?.[0]).toMatchObject({kind:'url',url:expect.stringMatching(/^https:\/\/groups\.example\.org\/group-form\/open#[a-f0-9]{64}$/)});
  expect(max.sent.at(-1)?.text.includes('Регистрация №')).toBe(open);
  await tap(router, confirm);
  expect((await db.query('SELECT type,intake_intent FROM requests')).rows).toEqual([{ type: 'lead_group', intake_intent: 'open' }]);
  expect((await db.query('SELECT id FROM event_registrations')).rowCount).toBe(open ? 1 : 0);
  expect((await db.query('SELECT id FROM users WHERE consent_at IS NOT NULL')).rowCount).toBe(1);
  expect(telegram.sent).toHaveLength(1);
  await tap(router, 'max-menu:home');
  expect(max.sent.at(-1)?.buttons?.flat().some(b => b.text === 'Моя регистрация')).toBe(open);
  await tap(router, 'max-menu:match');
  expect(formData(CB.confirm)).toContain('max-menu:form:');
});

test('приглашение существующего ведущего даёт один номер без новой заявки, повтор показывает карточку', async () => {
  const today = moscowDate();
  const campaign = await new EventPrograms(db).create({
    key: randomUUID(), title: 'Кампания для ведущих', startDate: today, registrationOpen: today,
    previousId: null, previousVersion: null,
  });
  const router = makeRouter(true);
  const invite = () => router.handle({ kind: 'start', ctx: context(), payload: 'campaign_' + campaign.id });
  await invite();
  await tap(router, formData(CB.consentYes));
  await router.handle({ kind: 'text', ctx: context(), text: 'Тестов Тест Тестович' });
  await router.handle({ kind: 'contact', ctx: context(), phone: '79001234567', isOwn: true, verifiedMaxPhone: true });
  await tap(router, formData('church:0'));
  await tap(router, formData(CB.mdgLeader));
  await tap(router, formData(CB.confirm));
  expect(max.sent.at(-1)?.text).toContain('Регистрация №');
  await invite();
  expect(max.photos.at(-1)?.caption).toContain(campaign.title);
  expect((await db.query('SELECT 1 FROM requests')).rowCount).toBe(0);
  expect((await db.query('SELECT 1 FROM event_registrations')).rowCount).toBe(1);
  expect(telegram.sent).toHaveLength(0);
});

test('две роли ведущего и посещение третьей группы учитываются вместе', async () => {
  const user = await seedUser(db, { id: account, platform: 'max' });
  const alias = await seedUser(db, { id: '456', platform: 'telegram' });
  await db.query("INSERT INTO event_user_aliases(alias_user_id,canonical_user_id,linked_by) VALUES ($1,$2,'test')", [alias, user]);
  const groups = await db.query(
    `INSERT INTO groups(leader,district,direction_id,status,source,leader_user_id,co_leader_user_id)
     SELECT 'Ведущий','Приморский',group_direction_id('очно'),'Функционирует','ui',
            CASE WHEN n=1 THEN $1::bigint END, CASE WHEN n=2 THEN $2::bigint END
     FROM generate_series(1,3) n RETURNING id`, [user, alias],
  );
  const ids = groups.rows.map(row => Number(row.id));
  await db.query('INSERT INTO group_members(group_id,user_id) VALUES ($1,$2)', [ids[2], user]);
  const router = makeRouter();
  await tap(router, 'max-menu:groups');
  expect(max.sent.at(-1)?.buttons?.flat().map(b => b.text)).toContain('Мои группы');
  await tap(router, 'max-menu:mine');
  expect(max.sent.at(-1)?.text.match(/Группа №/g)).toHaveLength(3);
  expect(max.sent.at(-1)?.text).toContain('Посещаю');
  expect(await campaignGroupMembership(db, alias)).toEqual([
    { id: ids[0], role: 'leader' }, { id: ids[1], role: 'leader' }, { id: ids[2], role: 'member' },
  ]);
});

test('проверяем подпись и владельца контакта MAX', () => {
  const vcf_info = 'BEGIN:VCARD\r\nTEL;TYPE=cell:79990000000\r\nEND:VCARD\r\n';
  const hash = createHmac('sha256', 'test').update(vcf_info).digest('hex');
  const payload = { vcf_info, hash, max_info: { user_id: 42 } };
  expect(signedMaxPhone('test', 42, payload)).toBe('+79990000000');
  expect(signedMaxPhone('test', 43, payload)).toBeNull();
  expect(signedMaxPhone('test', 42, { ...payload, hash: '' })).toBeNull();
  expect(signedMaxPhone('test', 42, { ...payload, vcf_info: vcf_info.replace('99', '90') })).toBeNull();
});

test('пилот проходит до конца без заявки, обновления профиля и уведомлений', async () => {
  const router = makeRouter();
  const say = (text: string) => router.handle({ kind: 'text', ctx: context(), text });
  await tap(router, 'max-menu:match');
  await tap(router, formData(CB.consentYes));
  await router.handle({ kind: 'contact', ctx: context(), phone: '79001234567', isOwn: true });
  expect(max.sent.at(-1)?.text).toContain('не подтверждён');
  await router.handle({ kind: 'contact', ctx: context(), phone: '79001234567', isOwn: true, verifiedMaxPhone: true });
  await say('Тестов Тест Тестович');
  await say('м. Лесная');
  expect(max.sent.at(-1)?.text).toContain('На какой улице');
  await say('Лесная, 15');
  await tap(router, formData('age:2'));
  expect(max.sent.at(-1)?.text).toContain('Лесная, 15');
  await tap(router, formData(CB.confirm));
  expect(max.sent.at(-1)?.text).toContain('не отправлена');
  for (const table of ['requests','event_registrations','max_menu_sessions']) {
    expect((await db.query('SELECT 1 FROM ' + table)).rowCount).toBe(0);
  }
  expect((await db.query('SELECT 1 FROM users WHERE consent_at IS NOT NULL AND phone IS NULL')).rowCount).toBe(1);
  expect(telegram.sent).toHaveLength(0);
});

test('прошлый номер скрыт, состав и доступ к адресу проверяются заново', async () => {
  const id = await seedUser(db, { id: account, platform: 'max' });
  const router = makeRouter();
  await db.query('UPDATE users SET registration_no=500 WHERE id=$1', [id]);
  await tap(router, 'max-menu:home');
  expect(max.sent.at(-1)?.buttons?.flat().map(b => b.text)).not.toContain('Моя регистрация');
  await tap(router, 'max-menu:status');
  expect(max.sent.at(-1)?.text).not.toContain('500');
  await db.query("INSERT INTO groups(leader,district,direction_id,status,source,leader_user_id,day,address) VALUES ('Иван','Центр',group_direction_id('очно'),'Функционирует','ui',$1,'Пятница','Тестовая 7')", [id]);
  await tap(router, 'max-menu:groups');
  expect(max.sent.at(-1)?.buttons?.flat().map(b=>b.text)).toContain('Моя группа');
  await tap(router, 'max-menu:mine');
  expect(max.sent.at(-1)?.text).toContain('Тестовая 7');
  expect(max.sent.at(-1)?.text).toContain('Пятница');
  await db.query('UPDATE groups SET chamber=true');
  await tap(router, 'max-menu:mine');
  expect(max.sent.at(-1)?.text).not.toContain('Тестовая 7');
  await db.query('UPDATE groups SET chamber=false,leader_user_id=NULL');
  await tap(router, 'max-menu:mine');
  expect(max.sent.at(-1)?.text).not.toContain('Тестовая 7');
});

test('при поиске по номеру нужны подписанный контакт и единственная карточка', async () => {
  const router = makeRouter();
  const person = await db.query("INSERT INTO persons(full_name,phone) VALUES ('Тест Тест','8 (900) 123-45-67') RETURNING id");
  const group = await db.query("INSERT INTO groups(leader,district,direction_id,status,source,address) VALUES ('Ведущий','Центр',group_direction_id('очно'),'Функционирует','ui','Лесная 5') RETURNING id");
  await db.query('INSERT INTO group_members(group_id,person_id) VALUES ($1,$2)', [group.rows[0].id, person.rows[0].id]);
  const lookup = async () => {
    await tap(router, 'max-menu:lookup');
    if (max.sent.at(-1)?.buttons?.flat().some(b => b.kind === 'callback' && b.data.endsWith(CB.consentYes))) {
      await tap(router, formData(CB.consentYes));
    }
    const contact = { kind: 'contact' as const, phone: '+79001234567', isOwn: true };
    await router.handle({ ...contact, ctx: context() });
    expect(max.sent.at(-1)?.text).toContain('не подтверждён');
    await router.handle({ ...contact, ctx: context(), verifiedMaxPhone: true });
    return max.sent.at(-1)?.text;
  };
  expect(await lookup()).toContain('Лесная 5');
  await db.query("INSERT INTO persons(full_name,phone) VALUES ('Другой Человек','+79001234567')");
  expect(await lookup()).not.toContain('Лесная 5');
  expect((await db.query('SELECT 1 FROM requests')).rowCount).toBe(0);
});

test('улица обязательна, дом необязателен', () => {
  for (const s of ['Центр', 'Приморский район', 'м. Лесная', 'у ТЦ 5', 'ориентир 12', 'район 5', 'ул.', 'Дом 12', 'Невский']) {
    expect(hasStreet(s), s).toBe(false);
  }
  for (const s of ['ул. Рылеева', 'Невский проспект', 'Лесная, 15', 'ул. Жукова, д. 12', 'наб. Фонтанки', 'Морская улица']) {
    expect(hasStreet(s), s).toBe(true);
  }
});

test('общий запуск открывает группы в личке, не активирует пробную анкету и не отвечает группе', async () => {
  const pilot = makeRouter();
  await tap(pilot, 'max-menu:match');
  const old = formData(CB.consentYes);
  const router = makeRouter(true, 'all');
  await tap(router, old);
  expect(max.sent.at(-1)?.text).toContain('прежнему шагу');
  const count = max.sent.length;
  await router.handle({ kind: 'text', text: '/menu', ctx: { ...context('555'), maxEvent: { key: randomUUID(), privateChat: false } } });
  expect(max.sent).toHaveLength(count);
  await router.handle({ kind: 'start', payload: 'menu', ctx: context('555') });
  expect(max.sent.at(-1)?.buttons?.flat().map(b=>b.text)).toEqual(['Домашние группы']);
  expect((await db.query('SELECT 1 FROM requests')).rowCount).toBe(0);
  expect(telegram.sent).toHaveLength(0);
});

test('подбор запрашивает номер при отсутствии согласия, сохраняет согласие, улицу и возраст', async () => {
  const router = makeRouter(true);
  const id = await seedUser(db, { id: account, platform: 'max' });
  await db.query("UPDATE users SET full_name='Тестов Тест', phone='+79001234567', consent_at=NULL, location='метро', address_raw='Центр', age=NULL WHERE id=$1",[id]);
  await tap(router,'max-menu:match');
  await tap(router,formData(CB.consentNo));
  expect((await db.query('SELECT consent_at FROM users WHERE id=$1',[id])).rows[0].consent_at).toBeNull();
  await tap(router,'max-menu:match');
  await tap(router,formData(CB.consentYes));
  expect(max.sent.at(-1)?.text).toContain('номером');
  const consent = (await db.query('SELECT consent_at FROM users WHERE id=$1',[id])).rows[0].consent_at;
  expect(consent).toBeTruthy();
  await db.query('DELETE FROM max_menu_sessions');
  const next = makeRouter(true);
  await tap(next,'max-menu:match');
  expect(max.sent.at(-1)?.text).toContain('На какой улице');
  await next.handle({kind:'text',text:'Невский проспект',ctx:context()});
  await tap(next, formData('age:3'));
  expect(max.sent.at(-1)?.text).toContain('40-55');
  expect(telegram.sent).toHaveLength(0);
  await tap(next, formData(CB.confirm));
  expect(max.sent.at(-1)?.text).toContain('позвонит распределитель');
  expect(max.sent.at(-1)?.buttons?.[0]?.[0]).toMatchObject({kind:'url',url:expect.stringContaining('/group-form/join#')});
  expect((await db.query('SELECT age, address_raw, consent_at FROM users WHERE id=$1',[id])).rows[0]).toEqual({
    age:'40-55',address_raw:'Невский проспект',consent_at:consent,
  });
  await tap(next, 'max-menu:match');
  expect(formData(CB.confirm)).toContain('max-menu:form:');
  expect((await db.query('SELECT 1 FROM requests')).rowCount).toBe(1);
});
