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

test('повторный подбор из состава не создаёт дубли, прошлые назначения остаются исполненными', async () => {
  const id = await request();
  await repo.approve(id, group, 'координатор', opts);
  const members = new MembersRepo(db);
  const [a,b] = await Promise.all([members.startPlacement('u'+user, 'координатор'),members.startPlacement('u'+user, 'координатор')]);
  expect(a).toBeTruthy();
  expect(a).toBe(b);
  expect(a).not.toBe(id);
  expect(await members.startPlacement('u9999999','координатор')).toBeNull();
  expect((await db.query("SELECT 1 FROM requests WHERE status='Исполнена' AND id=$1", [id])).rowCount).toBe(1);
  expect(await current()).toHaveLength(1);
});

test('утверждение без выбора сохраняет все группы, перевод снимает только выбранные участия и сохраняет роли', async () => {
  const other = await makeGroup();
  const keep = await makeGroup();
  const target = await makeGroup();
  await db.query('UPDATE groups SET leader_user_id=$1 WHERE id=$2', [user,group]);
  await db.query('UPDATE groups SET co_leader_user_id=$1 WHERE id=$2', [user,other]);
  await db.query('INSERT INTO group_members(group_id,user_id) VALUES ($1,$2)', [group,user]);
  const old = await request();
  await repo.approve(old, other, 'координатор', opts);
  await repo.approve(await request(), keep, 'координатор', opts);
  const initial = await current();
  expect(initial.map((m) => m.group_id)).toEqual([group,other,keep]);
  const endMemberships = initial.slice(0,2).map(m => ({ groupId: m.group_id, membershipKey:m.membership_key }));
  const id = await request();
  expect(await repo.approve(id,target,'координатор',{ ...opts,endMemberships })).toEqual({ ok:true });
  expect((await current()).map(m => m.group_id)).toEqual([keep,target]);
  expect((await db.query('SELECT leader_user_id FROM groups WHERE id=$1', [group])).rows[0].leader_user_id).toBe(user);
  expect((await db.query('SELECT co_leader_user_id FROM groups WHERE id=$1', [other])).rows[0].co_leader_user_id).toBe(user);
  expect((await db.query('SELECT status,group_id FROM requests WHERE id=$1',[old])).rows[0]).toEqual({status:'Исполнена',group_id:other});
  expect((await new MembersRepo(db).participations()).previous).toHaveLength(2);
  expect((await service().views()).people.items[0]!.groups).toHaveLength(2);
});

test('устаревший выбор или чужой человек откатывают весь перевод, даже при подтверждении переполненной группы', async () => {
  const second = await makeGroup();
  const target = await makeGroup();
  await db.query('UPDATE groups SET people=12 WHERE id=$1',[target]);
  await db.query('INSERT INTO group_members(group_id,user_id) VALUES ($1,$3),($2,$3)', [group,second,user]);
  const endMemberships = (await current()).map(m => ({groupId:m.group_id,membershipKey:m.membership_key}));
  await db.query("SELECT end_group_participation($1,$2,'Выход','координатор')",[second,'u'+user]);
  await db.query('INSERT INTO group_members(group_id,user_id) VALUES ($1,$2)', [second,user]);
  const id = await request();
  const before = await current();
  expect(await repo.approve(id,target,'координатор',{ ...opts,endMemberships })).toMatchObject({ok:false,error:'group_full'});
  expect(await repo.approve(id,target,'координатор',{ ...opts,force:true,endMemberships })).toMatchObject({ok:false,error:'conflict'});
  expect(await current()).toEqual(before);
  expect((await db.query('SELECT status FROM requests WHERE id=$1',[id])).rows[0].status).toBe('Новая');
  expect((await db.query("SELECT 1 FROM audit_log WHERE action='group.member.end'")).rowCount).toBe(1);
  expect((await db.query('SELECT 1 FROM placement_notices')).rowCount).toBe(0);
});

test('перевод карточки без регистрации, запрет выхода из целевой и чужой групп', async () => {
  const { createActions } = await import('../src/home-groups/actions.js');
  const actions = createActions(repo,opts);
  const target = await makeGroup();
  const person = await new MembersRepo(db).addNewPerson(group, {
    fio:'Анна', phone:null,age:null,place:null,note:null,
  },{joinedOn:null,note:null},'координатор');
  if (!person.ok) throw new Error('нет карточки');
  const id = (await new MembersRepo(db).startPlacement(person.personKey,'координатор'))!;
  await db.query("UPDATE requests SET responsible='Анна' WHERE id=$1",[id]);
  const membershipKey = (await new MembersRepo(db).participations()).active[0]!.membershipKey;
  const endMemberships = [{groupId:group,membershipKey}];
  for (const choices of [[{groupId:target,membershipKey}], [...endMemberships, ...endMemberships], [{groupId:group}], 'all']) {
    expect(await actions.approve(id,{groupId:target,endMemberships:choices},'а')).toMatchObject({ok:false,error:'bad_request'});
  }
  expect(await actions.approve(await request(),{groupId:target,endMemberships},'а')).toMatchObject({ok:false,error:'conflict'});
  expect(await actions.approve(id,{groupId:target,endMemberships},'а')).toEqual({ok:true});
  expect((await new MembersRepo(db).participations()).active).toMatchObject([{group_id:target,personKey:person.personKey}]);
});

test('ручная смена группы из карточки не оставляет человека в двух группах при ошибке', async () => {
  const target = await makeGroup();
  await db.query('INSERT INTO group_members(group_id,user_id) VALUES ($1,$2)', [group,user]);
  const original = (await current())[0]!;
  const { members } = service();
  const transfer = (membershipKey:string) => members.add(target,
    { personKey:'u'+user, moveFrom:{groupId:group,membershipKey} },'координатор');
  expect(await transfer('m999p0')).toMatchObject({ ok:false });
  expect(await current()).toEqual([original]);
  expect(await transfer(original.membership_key)).toMatchObject({ ok:true });
  expect(await current()).toMatchObject([{group_id:target}]);
  expect((await new MembersRepo(db).participations()).previous[0]?.reason).toContain('Перевод');
});

test('при одновременном закрытии и переводе нельзя забрать из группы уже выбывшего участника', async () => {
  const target = await makeGroup();
  const id = await request();
  await db.query('INSERT INTO group_members(group_id,user_id) VALUES ($1,$2)', [group,user]);
  const membershipKey = (await current())[0]!.membership_key;
  const closing = await db.connect();
  try {
    await closing.query('BEGIN');
    await closing.query('SELECT id FROM groups WHERE id=$1 FOR UPDATE', [group]);
    const transfer = repo.approve(id,target,'координатор',{ ...opts,endMemberships:[{groupId:group,membershipKey}] });
    await closing.query("SELECT end_group_participation($1,$2,'Закрытие группы','старший',$3)", [group,'u'+user,membershipKey]);
    await closing.query("UPDATE groups SET status='Закрыта' WHERE id=$1", [group]);
    await closing.query('COMMIT');
    expect(await transfer).toMatchObject({ ok:false, error:'conflict' });
    expect((await db.query('SELECT status FROM requests WHERE id=$1', [id])).rows[0].status).toBe('Новая');
    expect(await current()).toEqual([]);
    expect(await service().members.add(group,{personKey:'u'+user},'координатор')).toMatchObject({ok:false});
  } finally {
    await closing.query('ROLLBACK');
    closing.release();
  }
});

test('помощник показывает актуальный состав без дублей и исключает завершённые назначения', async () => {
  const second = await makeGroup();
  await db.query('INSERT INTO group_members(group_id,user_id) VALUES ($1,$2)', [group,user]);
  for (const groupId of [group,second]) await repo.approve(await request(),groupId,'координатор',opts);
  expect((await db.query('SELECT group_id FROM assistant.placements')).rows).toEqual([{group_id:second}]);
  await db.query("SELECT end_group_participation($1,$2,'Перевод','координатор')",[second,'u'+user]);
  expect((await db.query('SELECT * FROM assistant.placements')).rowCount).toBe(0);
  expect((await db.query('SELECT group_id FROM assistant.members')).rows).toEqual([{group_id:group}]);
});
