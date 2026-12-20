import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Pool } from 'pg';
import { seedCoordinator, seedUser, setupTestDb, truncateAll } from './helpers/testDb.js';
import { RequestsRepo } from '../src/db/repos/requests.repo.js';
import { surveyAllowed, webLink, createSurveyLink, groupSurvey } from '../src/home-groups/groupSurvey.js';

let db: Pool;
beforeAll(async () => { db = await setupTestDb(); });
beforeEach(async () => { await truncateAll(db); });
afterAll(async () => { await db?.end(); });

const origin = 'https://groups.example.org';
test('анкета относится только к своей заявке, одну ссылку нельзя отправить дважды', async () => {
  const user = await seedUser(db, { id: '567', platform: 'max' });
  const repo = new RequestsRepo(db);
  const a = await repo.create(user, 'join_group', undefined, 'бот', undefined, 'join');
  const b = await repo.create(user, 'lead_group', undefined, 'бот', undefined, 'open');
  expect(await createSurveyLink(db, 'http://example.org', a.id, 'join')).toBeUndefined();
  expect(await createSurveyLink(db, origin, a.id, 'open')).toBeUndefined();
  const key = new URL((await createSurveyLink(db, origin, a.id, 'join'))!).hash.slice(1);
  expect((await db.query('SELECT token_hash FROM group_questionnaires')).rows[0].token_hash).not.toBe(key);
  const send = groupSurvey(db,'567');
  expect(await send(key,'open',null,true)).toBe(410);
  expect(await send(key,'join',null,true)).toBe(200);
  for (const input of [{}, {days:['Bad']}, {unknown:['x']}, {job:['x'.repeat(501)]}]) {
    expect(await send(key,'join',input,false)).toBe(400);
  }
  const save = () => send(key,'join',{hobby:[' Шахматы '],transport:['Пешком'],channel:['max'],agree:['yes']},false);
  expect((await Promise.all([save(), save()])).sort()).toEqual([200,410]);
  const rows = await repo.forDashboard();
  expect(rows.find(x => x.id === a.id)?.survey_fields).toContainEqual({label:'Анкета · Увлечения',value:'Шахматы'});
  expect(rows.find(x => x.id === b.id)?.survey_fields).toBeNull();
  const second = new URL((await createSurveyLink(db, origin, b.id, 'open'))!).hash.slice(1);
  await db.query("UPDATE group_questionnaires SET expires_at=now()-interval '1 minute'");
  expect(await send(second,'open',{days:['Пн']},false)).toBe(410);
});

test.each(['join','open'] as const)('QR %s: проверка роли, запись данных и сохранение по ID', async intent=>{
  const user=await seedUser(db,{id:'777',platform:'max'});
  await db.query("INSERT INTO staff (login,full_name,role,created_by,user_id) VALUES ('tester','Тест','admin','test',$1)",[user]);
  expect(await surveyAllowed(db,user,'567')).toBe(false);
  const coord=await seedCoordinator(db,'Тест',['Катализатор']);
  await db.query('UPDATE staff SET coordinator_id=$1',[coord]);
  expect(await surveyAllowed(db,user,'567')).toBe(true);
  const key=new URL(await webLink(db,origin,user,intent,'+79001112233')).hash.slice(1);
  const send=groupSurvey(db,'567');
  const answers={fio:['Тест Тестов'],address:['Невский проспект'],age:['25-40'],job:['Техник'],family:['В браке'],
    channel:['email'],email:['test@example.org'],agree:['yes'],transport:['На машине'],days:['Пн']};
  await db.query('UPDATE staff SET active=false');
  expect(await send(key,intent,answers,false)).toBe(410);
  await db.query('UPDATE staff SET active=true');
  expect(await send(key,intent,{...answers,transport:undefined},false)).toBe(400);
  expect(await send(key,intent,answers,false)).toBe(200);
  expect(await send(key,intent,answers,false)).toBe(410);
  const rows=await db.query(`SELECT u.id, u.profession,u.material_channel,u.age,u.family_status,u.address_raw,q.transport,r.intake_intent
    FROM users u JOIN requests r ON u.id=r.user_id JOIN group_questionnaires q ON q.user_id=u.id AND q.request_id=r.id`);
  expect(rows.rows).toEqual([{id:user,profession:'Техник',material_channel:'email',age:'25-40',family_status:'В браке',address_raw:'Невский проспект',transport:'car',intake_intent:intent}]);
});
