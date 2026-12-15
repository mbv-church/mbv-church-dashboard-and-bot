import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { Router } from '../src/core/router.js';
import { maxMenuAllowed } from '../src/core/maxRegistrationMenu.js';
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

function makeRouter(submit = false) {
  return new Router(createDeps({
    db, platforms: new Map<PlatformName, Platform>([['max', max], ['telegram', telegram]]),
    admins: new Map([['telegram', ['700']]]), extraQuestions: 'off', broadcastRate: 1000,
    schedule: { startDate: '2026-11-01', totalDays: 40, broadcastTime: '07:00', timezone: 'Europe/Moscow' },
  }), { maxMenuAudience: 'max:' + account, maxMenuSubmissions: submit });
}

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
  expect(max.sent.at(-1)?.text).toContain('предпросмотр');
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
  await tap(router, 'max-menu:known');
  expect(max.sent.at(-1)?.buttons?.flat().map(b => b.text)).toEqual(['Назад', 'Главное меню']);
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

test.each([false, true])('заявка в известную группу, ранняя запись открыта = %s', async (open) => {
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
  await tap(router, formData(CB.consentYes));
  await say('ДГ-42');
  await say('Тестов Тест Тестович');
  await router.handle({ kind: 'contact', ctx: context(), phone: '79001234567', isOwn: true });
  await tap(router, formData('church:0'));
  await say('Центр');
  await tap(router, formData('age:0'));
  const confirm = formData(CB.confirm);
  expect(telegram.sent).toHaveLength(0);
  await tap(router, confirm);
  expect(max.sent.at(-1)?.text).toContain('Заявка передана');
  expect(max.sent.at(-1)?.text.includes('Регистрация №')).toBe(open);
  await tap(router, confirm);
  expect((await db.query('SELECT text FROM requests')).rows).toEqual([{ text: 'ДГ-42' }]);
  expect((await db.query('SELECT id FROM event_registrations')).rowCount).toBe(open ? 1 : 0);
  expect((await db.query('SELECT id FROM users WHERE consent_at IS NOT NULL')).rowCount).toBe(1);
  expect(telegram.sent).toHaveLength(1);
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
  await router.handle({ kind: 'contact', ctx: context(), phone: '79001234567', isOwn: true });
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
  const user = await seedUser(db, { id: '123', platform: 'max' });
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
  expect(await campaignGroupMembership(db, alias)).toEqual([
    { id: ids[0], role: 'leader' }, { id: ids[1], role: 'leader' }, { id: ids[2], role: 'member' },
  ]);
});
