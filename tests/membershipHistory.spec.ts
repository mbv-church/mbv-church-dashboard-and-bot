import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Pool } from 'pg';
import { PlacementRepo } from '../src/db/repos/placement.repo.js';
import { MembersRepo } from '../src/db/repos/members.repo.js';
import { composeService, engine } from '../src/home-groups/composition.js';
import { myGroups } from '../src/home-groups/events/myGroups.js';
import { campaignGroupMembership } from '../src/home-groups/events/membership.js';
import { setupTestDb, truncateAll } from './helpers/testDb.js';

let db: Pool;
let user: number;
let group: number;
let repo: PlacementRepo;
const opts = { force: false, defaultCapacity: 10 };
const makeGroup = async (): Promise<number> => (await db.query(
  `INSERT INTO groups (leader,district,direction_id,status,source)
   VALUES ('Ведущий','Приморский',group_direction_id('Основная церковь'),'Функционирует','ui') RETURNING id`,
)).rows[0].id;
const request = async (): Promise<number> => (await db.query(
  `INSERT INTO requests (user_id,type,status,origin,responsible) VALUES ($1,'join_group','Новая','ui','Анна') RETURNING id`, [user],
)).rows[0].id;
const service = () => composeService(db, engine, { defaultCapacity: 10, ttlMs: 0 });
const current = async () => (await db.query<{ group_id: number; membership_key: string }>(
  'SELECT group_id,membership_key FROM current_group_members WHERE user_id=$1 ORDER BY group_id', [user],
)).rows;

beforeAll(async () => { db = await setupTestDb(); });
afterAll(async () => { await db.end(); });
beforeEach(async () => {
  await truncateAll(db);
  group = await makeGroup();
  user = (await db.query(`INSERT INTO users (platform,platform_user_id,chat_id,full_name,registration_no,registered_at,complete)
    VALUES ('max','111','111','Мария',nextval('registration_no_seq'),now(),true) RETURNING id`)).rows[0].id;
  repo = new PlacementRepo(db);
});

test('утверждение видно в MAX, карточке человека и составе, повторный подбор не обрывает участие', async () => {
  const id = await request();
  expect(await repo.approve(id, group, 'координатор', opts)).toEqual({ ok: true });
  expect(await myGroups(db, user)).toMatchObject([{ id: group, role: 'Посещаю' }]);
  expect(await campaignGroupMembership(db, user)).toEqual([{ id: group, role: 'member' }]);
  await repo.reopen(id, 'координатор');
  const views = await service().views();
  expect(views.groups.items[0]!.members).toMatchObject([{ kind: 'placed', id, personKey: 'u' + user }]);
  expect(views.people.items[0]!.groups).toHaveLength(1);
  expect(views.requests.items[0]!.participations).toMatchObject([{ groupId: group }]);
  expect(await myGroups(db, user)).toHaveLength(1);
});

test('две заявки и ручная запись одного участника дают одну строку и одно место, выход сохраняет историю', async () => {
  await db.query('INSERT INTO group_members(group_id,user_id,joined_on) VALUES ($1,$2,$3)', [group,user,'2026-01-01']);
  for (let i = 0; i < 2; i++) await repo.approve(await request(), group, 'координатор', opts);
  expect(await current()).toHaveLength(1);
  expect((await repo.placedSinceFeedback()).get(group)).toBe(1);
  expect((await service().views()).groups.items[0]!.members).toHaveLength(1);
  await db.query("SELECT end_group_participation($1,$2,'Закрытие группы','координатор')", [group,'u' + user]);
  expect(await myGroups(db, user)).toEqual([]);
  expect(await current()).toEqual([]);
  expect((await repo.placedSinceFeedback()).size).toBe(0);
  const views = await service().views();
  expect(views.people.items[0]!.participationHistory).toMatchObject([{ reason: 'Закрытие группы', joinedOn: '2026-01-01' }]);
  expect(views.people.items[0]!.groups).toEqual([]);
  expect(views.groups.items[0]!.members).toEqual([]);
  expect((await db.query("SELECT 1 FROM requests WHERE status='Исполнена' AND group_id=$1", [group])).rowCount).toBe(2);
  expect(await new MembersRepo(db).add(group, { kind:'u', id:user }, { joinedOn:null, note:null }, 'координатор')).toMatchObject({ ok:true });
});

test('исполненная при импорте заявка получает участие без вымышленной даты и повторная правка не отменяет выход', async () => {
  const { rows } = await db.query(`INSERT INTO requests(type,status,group_id,fio,origin)
    VALUES ('join_group','Исполнена',$1,'Анна','таблица') RETURNING id`,[group]);
  const participation = (await new MembersRepo(db).participations()).active[0]!;
  expect(participation.personKey).toMatch(/^p\d+$/);
  expect(participation.placedOn).toBeNull();
  await db.query("SELECT end_group_participation($1,$2,'Перевод','координатор')", [group,participation.personKey]);
  await db.query('UPDATE requests SET group_id=group_id, status=status, note=$1 WHERE id=$2', ['текст',rows[0].id]);
  expect((await new MembersRepo(db).participations()).active).toEqual([]);
});
