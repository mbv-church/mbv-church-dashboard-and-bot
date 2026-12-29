import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { PlacementRepo } from '../src/db/repos/placement.repo.js';
import { setupTestDb, truncateAll } from './helpers/testDb.js';

let db: Pool;
let repo: PlacementRepo;
const OPTS = { force: false, defaultCapacity: 10 };

beforeAll(async () => { db = await setupTestDb(); repo = new PlacementRepo(db); });
afterAll(async () => { await db.end(); });
beforeEach(async () => { await truncateAll(db); });

async function group(over: { status?: string; people?: number | null; doNotRefer?: boolean; leader?: string; archived?: boolean } = {}): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO groups (leader, district, direction_id, status, people, do_not_refer, source, archived_at)
     VALUES ($1, 'Приморский', group_direction_id('Основная церковь'), $2, $3, $4, 'ui', CASE WHEN $5 THEN now() END) RETURNING id`,
    [over.leader ?? 'Иван Петров', over.status ?? 'Функционирует', over.people ?? 3, over.doNotRefer ?? false, over.archived ?? false],
  );
  return rows[0]!.id;
}

async function request(over: { status?: string; origin?: string; responsible?: string | null } = {}): Promise<number> {
  // Ответственный по умолчанию есть: без «В работе у» заявку утвердить нельзя (проверено отдельным тестом).
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO requests (type, status, fio, origin, responsible) VALUES ('join_group', $1, 'Мария', $2, $3) RETURNING id`,
    [over.status ?? 'Новая', over.origin ?? 'ui', over.responsible === undefined ? 'Анна' : over.responsible],
  );
  return rows[0]!.id;
}

const row = async (id: number) =>
  (await db.query('SELECT status, group_id, final_group, callback, origin, handled_by FROM requests WHERE id = $1', [id])).rows[0];
const audits = async () => (await db.query('SELECT * FROM audit_log ORDER BY id')).rows;
const proposals = async () => (await db.query('SELECT * FROM placement_proposals ORDER BY id')).rows;

describe('утверждение', () => {
  test('утверждение закрывает заявку, привязывает группу и пишет журнал «было → стало»', async () => {
    const g = await group({ leader: 'Иван Петров' });
    const r = await request();
    expect(await repo.approve(r, g, 'mbv_admin', OPTS)).toEqual({ ok: true });

    const after = await row(r);
    expect(after).toMatchObject({ status: 'Исполнена', group_id: g, handled_by: 'mbv_admin' });
    expect(after.final_group).toBe(`ДГ-${String(g).padStart(4, '0')}, Иван Петров`);

    const [entry] = await audits();
    expect(entry).toMatchObject({ actor: 'mbv_admin', service: 'home-groups', action: 'request.approve', entity_type: 'request' });
    expect(Number(entry.entity_id)).toBe(r);
    expect(entry.before).toMatchObject({ status: 'Новая', group_id: null });
    expect(entry.after).toMatchObject({ status: 'Исполнена', group_id: g });
  });

  test.each([null, '', '   '])('без ответственного («В работе у» = %j) утвердить нельзя, и заявка не меняется', async (responsible) => {
    const g = await group();
    const r = await request({ responsible });
    expect(await repo.approve(r, g, 'mbv_admin', OPTS)).toMatchObject({ ok: false, error: 'no_responsible' });
    expect(await row(r)).toMatchObject({ status: 'Новая', group_id: null });
    expect(await audits()).toHaveLength(0);
  });

  test('повторное утверждение уже закрытой заявки отвечает «уже обработали» и ничего не меняет', async () => {
    const g = await group();
    const r = await request({ status: 'Исполнена' });
    const res = await repo.approve(r, g, 'mbv_admin', OPTS);
    expect(res).toMatchObject({ ok: false, error: 'already_closed' });
    expect(await audits()).toHaveLength(0);
    expect((await row(r)).group_id).toBeNull();
  });

  test('два одновременных утверждения одной заявки проходят только одно', async () => {
    const g1 = await group();
    const g2 = await group({ leader: 'Пётр Сидоров' });
    const r = await request();
    const results = await Promise.all([repo.approve(r, g1, 'a', OPTS), repo.approve(r, g2, 'b', OPTS)]);
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });

  test('несуществующая заявка — not_found', async () => {
    const g = await group();
    expect(await repo.approve(99999, g, 'a', OPTS)).toMatchObject({ ok: false, error: 'not_found' });
  });

  test.each([
    ['«Не направлять»', { doNotRefer: true }],
    ['закрытая', { status: 'Закрыта' }],
    ['в архиве', { archived: true }],
  ])('группа %s недоступна для утверждения даже с force', async (_name, over) => {
    const g = await group(over);
    const r = await request();
    expect(await repo.approve(r, g, 'a', { ...OPTS, force: true })).toMatchObject({ ok: false, error: 'group_unavailable' });
    expect((await row(r)).status).toBe('Новая');
  });

  test('в полной группе утверждение просит подтверждения, а с force проходит и помечается в журнале', async () => {
    const g = await group({ people: 10 });
    const r = await request();
    expect(await repo.approve(r, g, 'a', OPTS)).toMatchObject({ ok: false, error: 'group_full' });
    expect((await row(r)).status).toBe('Новая');

    expect(await repo.approve(r, g, 'a', { ...OPTS, force: true })).toEqual({ ok: true });
    expect((await audits())[0].note).toBe('утверждено без свободных мест');
  });

  test('если число участников неизвестно, места считаются свободными', async () => {
    const g = await group({ people: null });
    const r = await request();
    expect(await repo.approve(r, g, 'a', OPTS)).toEqual({ ok: true });
  });

  test('утверждение заявки из таблицы переводит её под управление интерфейса, иначе повторный перенос таблицы её сотрёт', async () => {
    const g = await group();
    const r = await request({ origin: 'таблица' });
    await repo.approve(r, g, 'a', OPTS);
    expect((await row(r)).origin).toBe('ui');
  });

  test('утверждение снимает отметку «нужен звонок»', async () => {
    const g = await group();
    const r = await request();
    await repo.setNeedCall(r, true, 'a');
    await repo.approve(r, g, 'a', OPTS);
    expect((await row(r)).callback).toBe(false);
  });

  test('действующее предложение на эту группу становится утверждённым, а прочие заменяются', async () => {
    const g1 = await group();
    const g2 = await group({ leader: 'Пётр' });
    const r = await request();
    await db.query(`INSERT INTO placement_proposals (request_id, group_id, source) VALUES ($1, $2, 'agent')`, [r, g1]);
    await repo.approve(r, g1, 'a', OPTS);
    const [p] = await proposals();
    expect(p).toMatchObject({ source: 'agent', status: 'approved', decided_by: 'a' });
    expect(await proposals()).toHaveLength(1);

    const r2 = await request();
    await db.query(`INSERT INTO placement_proposals (request_id, group_id, source) VALUES ($1, $2, 'agent')`, [r2, g1]);
    await repo.approve(r2, g2, 'a', OPTS);
    const rows = (await proposals()).filter((x) => Number(x.request_id) === r2);
    expect(rows.map((x) => x.status).sort()).toEqual(['approved', 'superseded']);
    expect(rows.find((x) => x.status === 'approved')).toMatchObject({ source: 'manual', group_id: g2 });
  });

  test('без сохранённого предложения утверждение записывается как решение координатора', async () => {
    const g = await group();
    const r = await request();
    await repo.approve(r, g, 'a', OPTS);
    expect(await proposals()).toMatchObject([{ source: 'manual', status: 'approved', decided_by: 'a' }]);
  });
});

describe('отказ', () => {
  test('отказ оставляет заявку открытой, запоминает причину и группу', async () => {
    const g = await group();
    const r = await request();
    expect(await repo.reject(r, g, 'time', null, 'a')).toEqual({ ok: true });
    expect((await row(r)).status).toBe('Новая');
    expect(await proposals()).toMatchObject([{ status: 'rejected', reject_reason: 'time', group_id: g }]);
    expect((await audits())[0].action).toBe('request.reject');
    expect((await repo.rejectedGroups()).get(r)).toEqual([g]);
  });

  test('причина «Другое» без комментария отклоняется', async () => {
    const g = await group();
    const r = await request();
    expect(await repo.reject(r, g, 'other', '  ', 'a')).toMatchObject({ ok: false, error: 'bad_request' });
    expect(await proposals()).toHaveLength(0);
  });

  test('неизвестная причина отклоняется', async () => {
    const g = await group();
    const r = await request();
    expect(await repo.reject(r, g, 'потому' as never, null, 'a')).toMatchObject({ ok: false, error: 'bad_request' });
  });

  test('повторный отказ той же группе не плодит строк', async () => {
    const g = await group();
    const r = await request();
    await repo.reject(r, g, 'far', null, 'a');
    await repo.reject(r, g, 'time', null, 'a');
    expect(await proposals()).toMatchObject([{ reject_reason: 'time' }]);
  });

  test('отказ по сохранённому предложению закрывает его, а не создаёт второе', async () => {
    const g = await group();
    const r = await request();
    await db.query(`INSERT INTO placement_proposals (request_id, group_id, source) VALUES ($1, $2, 'agent')`, [r, g]);
    await repo.reject(r, g, 'age', null, 'a');
    expect(await proposals()).toMatchObject([{ source: 'agent', status: 'rejected', reject_reason: 'age' }]);
  });

  test('закрытую заявку отклонять нельзя', async () => {
    const g = await group();
    const r = await request({ status: 'Аннулирована' });
    expect(await repo.reject(r, g, 'far', null, 'a')).toMatchObject({ ok: false, error: 'already_closed' });
  });
});

describe('нужен звонок', () => {
  test('отметка ставится и снимается, каждое изменение — в журнале', async () => {
    const r = await request();
    await repo.setNeedCall(r, true, 'a');
    expect((await row(r)).callback).toBe(true);
    await repo.setNeedCall(r, false, 'a');
    expect((await row(r)).callback).toBe(false);
    expect((await audits()).map((x) => x.action)).toEqual(['request.need_call', 'request.need_call_off']);
  });

  test('повторная отметка без изменений в журнал не пишется', async () => {
    const r = await request();
    await repo.setNeedCall(r, true, 'a');
    await repo.setNeedCall(r, true, 'a');
    expect(await audits()).toHaveLength(1);
  });

  test('закрытой заявке отметку ставить нельзя', async () => {
    const r = await request({ status: 'Исполнена' });
    expect(await repo.setNeedCall(r, true, 'a')).toMatchObject({ ok: false, error: 'already_closed' });
  });
});

describe('накопленные предложения', () => {
  const desired = (requestId: number, groupId: number) => ({
    requestId, groupId, confidence: 80, rationale: [{ tone: 'good', text: 'тот же район' }],
  });
  const active = async () =>
    (await db.query(`SELECT request_id, group_id, source, status, confidence, rationale FROM placement_proposals WHERE status = 'proposed' ORDER BY request_id`)).rows;

  test('новая заявка получает сохранённое предложение расчёта с уверенностью и причинами', async () => {
    const g = await group();
    const r = await request();
    expect(await repo.syncProposals([desired(r, g)], 'mbv_admin')).toEqual({ created: 1, replaced: 0, unchanged: 0 });
    expect(await active()).toMatchObject([{ request_id: r, group_id: g, source: 'script', confidence: 80, rationale: [{ text: 'тот же район' }] }]);
  });

  test('повторный запуск ничего не меняет: накопленное остаётся прежним', async () => {
    const g = await group();
    const r = await request();
    await repo.syncProposals([desired(r, g)], 'a');
    expect(await repo.syncProposals([desired(r, g)], 'a')).toEqual({ created: 0, replaced: 0, unchanged: 1 });
    expect((await proposals())).toHaveLength(1);
  });

  test('если расчёт теперь предлагает другую группу, прежнее предложение заменяется, а не копится рядом', async () => {
    const g1 = await group();
    const g2 = await group({ leader: 'Пётр' });
    const r = await request();
    await repo.syncProposals([desired(r, g1)], 'a');
    expect(await repo.syncProposals([desired(r, g2)], 'a')).toEqual({ created: 0, replaced: 1, unchanged: 0 });
    expect((await proposals()).map((p) => p.status).sort()).toEqual(['proposed', 'superseded']);
    expect((await active())[0].group_id).toBe(g2);
  });

  test('предложение, которого расчёт больше не даёт (группа заполнилась), снимается', async () => {
    const g = await group();
    const r = await request();
    await repo.syncProposals([desired(r, g)], 'a');
    expect(await repo.syncProposals([], 'a')).toEqual({ created: 0, replaced: 1, unchanged: 0 });
    expect(await active()).toHaveLength(0);
  });

  test('утверждённые и отклонённые предложения запуск не трогает', async () => {
    const g = await group();
    const r = await request();
    await repo.reject(r, g, 'far', null, 'a');
    await repo.syncProposals([], 'a');
    expect((await proposals())[0].status).toBe('rejected');
  });

  test('предложение модели без группы (только район) запуск не снимает', async () => {
    const r = await request();
    await db.query(`INSERT INTO placement_proposals (request_id, group_id, source) VALUES ($1, NULL, 'agent')`, [r]);
    await repo.syncProposals([], 'a');
    expect(await active()).toHaveLength(1);
  });

  test('у снятого пишется причина: группа закрылась для подбора, изменились данные или заменено; вернуть можно только первое', async () => {
    const g1 = await group();
    const g2 = await group({ leader: 'Пётр' });
    const r = await request();
    const withHash = (g: number, h: string) => ({ ...desired(r, g), inputHash: h });
    const ctx = (open: number[], h: string) => ({ openGroupIds: new Set(open), signatures: new Map([[r, h]]) });
    const reasons = async () =>
      (await db.query(`SELECT superseded_reason FROM placement_proposals WHERE status = 'superseded' ORDER BY id`)).rows.map((x) => x.superseded_reason);
    await repo.syncProposals([withHash(g1, 'a')], 'auto', undefined, ctx([g1, g2], 'a'));
    // g1 закрыли для подбора — ушёл в g2.
    await repo.syncProposals([withHash(g2, 'a')], 'auto', undefined, ctx([g2], 'a'));
    expect(await repo.restorableProposals()).toEqual(new Map([[r, [{ groupId: g1, inputHash: 'a' }]]]));
    // g2 тоже закрыли, а других нет: снято без замены — тоже «закрылась»; цепочка свежая первой.
    await repo.syncProposals([], 'auto', undefined, ctx([], 'a'));
    expect((await repo.restorableProposals()).get(r)).toEqual([{ groupId: g2, inputHash: 'a' }, { groupId: g1, inputHash: 'a' }]);
    // Человек нажал «Подобрать заново» — возвращать нечего.
    await repo.syncProposals([withHash(g1, 'a')], 'auto', undefined, ctx([g1, g2], 'a'));
    await repo.resetProposals(r, 'Вера');
    expect((await repo.restorableProposals()).get(r)).toBeUndefined();
    // Изменились данные — «data»; группа доступна, но заменена — «replaced».
    await repo.syncProposals([withHash(g1, 'a')], 'auto', undefined, ctx([g1, g2], 'a'));
    await repo.syncProposals([withHash(g2, 'b')], 'auto', undefined, ctx([g1, g2], 'b'));
    await repo.syncProposals([withHash(g1, 'b')], 'auto', undefined, ctx([g1, g2], 'b'));
    expect(await reasons()).toEqual(['unavailable', 'unavailable', null, 'data', 'replaced']);
    expect((await repo.restorableProposals()).get(r)).toBeUndefined();
  });

  test('запуск записывает сводку в журнал', async () => {
    const g = await group();
    const r = await request();
    await repo.syncProposals([desired(r, g)], 'auto');
    const entry = (await audits()).find((a) => a.action === 'matching.run')!;
    expect(entry).toMatchObject({ actor: 'auto', entity_type: 'matching', after: { created: 1, replaced: 0, unchanged: 0 } });
  });

  test('одновременные запуски не создают двух действующих предложений на заявку', async () => {
    const g = await group();
    const r = await request();
    await Promise.all([repo.syncProposals([desired(r, g)], 'a'), repo.syncProposals([desired(r, g)], 'b')]);
    expect(await active()).toHaveLength(1);
  });

  test('действующие предложения читаются как «заявка → группа и источник»', async () => {
    const g = await group();
    const r = await request();
    await repo.syncProposals([desired(r, g)], 'a');
    expect((await repo.activeProposals()).get(r)).toEqual({ groupId: g, source: 'script', inputHash: null, inputSnapshot: null });
  });

  test('утверждение без сохранённого предложения по-прежнему работает рядом с накопленными', async () => {
    const g = await group();
    const r = await request();
    await repo.syncProposals([desired(r, g)], 'a');
    expect(await repo.approve(r, g, 'a', OPTS)).toEqual({ ok: true });
    expect((await proposals())[0].status).toBe('approved');
  });
});

describe('счётчик участников: утверждённые после обратной связи', () => {
  async function approvedAt(groupId: number, at: string): Promise<number> {
    const r = await request();
    await repo.approve(r, groupId, 'a', { force: true, defaultCapacity: 10 });
    await db.query(`UPDATE audit_log SET at = $2 WHERE entity_id = $1 AND action = 'request.approve'`, [r, at]);
    return r;
  }

  test('считаются утверждения позже даты обратной связи; раньше или в тот же день — нет', async () => {
    const g = await group();
    await db.query(`UPDATE groups SET feedback_at = '2026-10-05' WHERE id = $1`, [g]);
    await approvedAt(g, '2026-10-04T10:00:00Z');
    await approvedAt(g, '2026-10-05T10:00:00Z');
    await approvedAt(g, '2026-10-06T10:00:00Z');
    await approvedAt(g, '2026-10-08T10:00:00Z');
    expect((await repo.placedSinceFeedback()).get(g)).toBe(2);
  });

  test('без даты обратной связи считаются все утверждения сервиса', async () => {
    const g = await group();
    await approvedAt(g, '2026-10-04T10:00:00Z');
    await approvedAt(g, '2026-10-08T10:00:00Z');
    expect((await repo.placedSinceFeedback()).get(g)).toBe(2);
  });

  test('правка заявки не удаляет активное участие, а вторую группу без утверждения в журнале не прибавляем', async () => {
    const g1 = await group();
    const g2 = await group({ leader: 'Пётр' });
    const r = await approvedAt(g1, '2026-10-08T10:00:00Z');
    await db.query(`UPDATE requests SET group_id = $2 WHERE id = $1`, [r, g2]);
    expect((await repo.placedSinceFeedback()).get(g1)).toBe(1);
    expect((await repo.placedSinceFeedback()).get(g2)).toBeUndefined();

    const r2 = await approvedAt(g1, '2026-10-08T11:00:00Z');
    await db.query(`UPDATE requests SET status = 'В работе' WHERE id = $1`, [r2]);
    expect((await repo.placedSinceFeedback()).get(g1)).toBe(2);
  });

  test('утверждения, сделанные не сервисом (заявки из таблицы), в счётчик не попадают', async () => {
    const g = await group();
    await db.query(`INSERT INTO requests (type, status, fio, group_id, origin) VALUES ('join_group', 'Исполнена', 'Из таблицы', $1, 'таблица')`, [g]);
    expect((await repo.placedSinceFeedback()).size).toBe(0);
  });
});

describe('улица и удобное время, поправленные координатором', () => {
  // Улица и время — данные человека заявки (миграция 057): правка пишет в его запись, заявка лишь ссылается на неё.
  const manual = async (id: number) => (await db.query(
    `SELECT coalesce(u.address_raw, p.address) AS manual_street, coalesce(u.schedule_raw, p.schedule) AS manual_schedule, r.origin
       FROM requests r LEFT JOIN users u ON u.id = r.user_id LEFT JOIN persons p ON p.id = r.person_id WHERE r.id = $1`, [id],
  )).rows[0];

  test('правка сохраняется у человека заявки, пустое значение убирает её, а непереданное поле не трогается', async () => {
    const r = await request();
    expect(await repo.setParams(r, { street: '  ул. Рылеева 32 ', schedule: 'пн, ср вечером' }, 'a')).toEqual({ ok: true });
    expect(await manual(r)).toMatchObject({ manual_street: 'ул. Рылеева 32', manual_schedule: 'пн, ср вечером' });
    await repo.setParams(r, { street: '' }, 'a');
    expect(await manual(r)).toMatchObject({ manual_street: null, manual_schedule: 'пн, ср вечером' });
    await repo.setParams(r, { schedule: null }, 'a');
    expect(await manual(r)).toMatchObject({ manual_street: null, manual_schedule: null });
  });

  test('в журнал идёт факт правки без текста: адрес — личные данные', async () => {
    const r = await request();
    await repo.setParams(r, { street: 'ул. Секретная 7', schedule: 'вечером' }, 'mbv_admin');
    const entry = (await audits()).find((a) => a.action === 'request.params')!;
    expect(entry).toMatchObject({ actor: 'mbv_admin', after: { street: true, schedule: true } });
    expect(JSON.stringify(entry)).not.toContain('Секретная');
    await repo.setParams(r, { street: null }, 'mbv_admin');
    expect((await audits()).filter((a) => a.action === 'request.params').at(-1)!.after).toEqual({ street: false });
  });

  test('повтор того же значения ничего не меняет и в журнал не пишет', async () => {
    const r = await request();
    await repo.setParams(r, { street: 'ул. А 1' }, 'a');
    await repo.setParams(r, { street: 'ул. А 1' }, 'a');
    expect((await audits()).filter((a) => a.action === 'request.params')).toHaveLength(1);
  });

  test('заявка из таблицы после правки переходит под управление интерфейса', async () => {
    const r = await request({ origin: 'таблица' });
    await repo.setParams(r, { street: 'ул. Б 2' }, 'a');
    expect((await manual(r)).origin).toBe('ui');
  });

  test.each([
    [{}, 'Нечего'],
    [{ street: 'я'.repeat(201) }, 'длинный'],
    [{ schedule: 'я'.repeat(201) }, 'длинный'],
  ])('%j отклоняется', async (patch, fragment) => {
    const r = await request();
    const res = await repo.setParams(r, patch, 'a');
    expect(res).toMatchObject({ ok: false, error: 'bad_request' });
    expect((res as { message: string }).message).toContain(fragment);
  });

  test('закрытой и несуществующей заявке править нельзя', async () => {
    const closed = await request({ status: 'Исполнена' });
    expect(await repo.setParams(closed, { street: 'х' }, 'a')).toMatchObject({ ok: false, error: 'already_closed' });
    expect(await repo.setParams(99999, { street: 'х' }, 'a')).toMatchObject({ ok: false, error: 'not_found' });
  });
});


describe('«подобрать заново» и отпечаток данных', () => {
  const d = (requestId: number, groupId: number, inputHash = 'h1') => ({ requestId, groupId, confidence: 80, rationale: [], inputHash });
  const hashOf = async (r: number) => (await db.query(`SELECT input_hash FROM placement_proposals WHERE request_id = $1 AND status = 'proposed'`, [r])).rows[0]?.input_hash;

  test('отпечаток сохраняется с предложением и читается вместе с закреплёнными', async () => {
    const g = await group();
    const r = await request();
    await repo.syncProposals([d(r, g, 'abc')], 'a');
    expect(await hashOf(r)).toBe('abc');
    expect((await repo.activeProposals()).get(r)).toEqual({ groupId: g, source: 'script', inputHash: 'abc', inputSnapshot: null });
  });

  test('та же группа по новым данным: предложение остаётся, отпечаток обновляется, замены нет', async () => {
    const g = await group();
    const r = await request();
    await repo.syncProposals([d(r, g, 'old')], 'a');
    expect(await repo.syncProposals([d(r, g, 'new')], 'a')).toEqual({ created: 0, replaced: 0, unchanged: 1 });
    expect(await hashOf(r)).toBe('new');
    expect((await proposals())).toHaveLength(1);
  });

  test('«заново» для одной заявки снимает только её предложение; отклонённое остаётся отклонённым', async () => {
    const g = await group();
    const g2 = await group({ leader: 'Пётр' });
    const r1 = await request();
    const r2 = await request();
    await repo.syncProposals([d(r1, g), d(r2, g2)], 'a');
    await repo.reject(r1, g2, 'far', null, 'a');
    expect(await repo.resetProposals(r1, 'mbv_admin')).toEqual({ ok: true });
    const rows = await proposals();
    expect(rows.find((x) => Number(x.request_id) === r1 && x.group_id === g)!.status).toBe('superseded');
    expect(rows.find((x) => Number(x.request_id) === r1 && x.group_id === g2)!.status).toBe('rejected');
    expect(rows.find((x) => Number(x.request_id) === r2)!.status).toBe('proposed');
    expect((await audits()).some((a) => a.action === 'request.rematch' && a.actor === 'mbv_admin')).toBe(true);
  });

  test('«заново» закрытой или несуществующей заявки отклоняется', async () => {
    const closed = await request({ status: 'Исполнена' });
    expect(await repo.resetProposals(closed, 'a')).toMatchObject({ ok: false, error: 'already_closed' });
    expect(await repo.resetProposals(99999, 'a')).toMatchObject({ ok: false, error: 'not_found' });
  });

  test('«пересчитать все» снимает закреплённое у открытых заявок и не трогает утверждённые', async () => {
    const g = await group();
    const open1 = await request();
    const open2 = await request();
    await repo.syncProposals([d(open1, g), d(open2, g)], 'a');
    const done = await request();
    await repo.approve(done, g, 'a', OPTS);
    expect(await repo.resetProposals(null, 'a')).toEqual({ ok: true });
    const rows = await proposals();
    expect(rows.filter((x) => x.status === 'proposed')).toHaveLength(0);
    expect(rows.filter((x) => Number(x.request_id) === done)[0]!.status).toBe('approved');
    expect((await audits()).find((a) => a.action === 'matching.rerun_all')!.after).toEqual({ reset: 2 });
  });

  test('синхронизация с ограничением по заявкам не снимает предложения остальных', async () => {
    const g = await group();
    const r1 = await request();
    const r2 = await request();
    await repo.syncProposals([d(r1, g), d(r2, g)], 'a');
    // Для r1 расчёт больше ничего не даёт, но ограничение только на r1: r2 остаётся.
    expect(await repo.syncProposals([], 'a', new Set([r1]))).toEqual({ created: 0, replaced: 1, unchanged: 0 });
    expect((await repo.activeProposals()).has(r2)).toBe(true);
    expect((await repo.activeProposals()).has(r1)).toBe(false);
  });
});
