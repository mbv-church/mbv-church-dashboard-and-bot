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
  expect(rows.find(x => x.id === b.id)?.transport).toBe('walk');
  const second = new URL((await createSurveyLink(db, origin, b.id, 'open'))!).hash.slice(1);
  await db.query("UPDATE group_questionnaires SET expires_at=now()-interval '1 minute'");
  expect(await send(second,'open',{days:['Пн']},false)).toBe(410);
});

test.each(['join','open'] as const)('QR %s: проверка роли, запись данных и сохранение по ID', async intent=>{
  const user=await seedUser(db,{id:'777',platform:'max',fio:'Тест Тестов',phone:'+79001112233'});
  await db.query("INSERT INTO staff (login,full_name,role,created_by,user_id) VALUES ('tester','Тест','admin','test',$1)",[user]);
  expect(await surveyAllowed(db,user,'567')).toBe(false);
  const coord=await seedCoordinator(db,'Тест',['Катализатор']);
  await db.query('UPDATE staff SET coordinator_id=$1',[coord]);
  expect(await surveyAllowed(db,user,'567')).toBe(true);
  const key=new URL(await webLink(db,origin,user,intent,'+79001112233')).hash.slice(1);
  const send=groupSurvey(db,'567');
  const answers={fio:['Тест Тестов'],address:['Невский проспект'],age:['25-40'],job:['Техник'],family:['В браке'],
    channel:['max'],agree:['yes'],transport:['На машине'],days:['Пн']};
  await db.query('UPDATE staff SET active=false');
  expect(await send(key,intent,answers,false)).toBe(410);
  await db.query('UPDATE staff SET active=true');
  expect(await send(key,intent,{...answers,transport:['Другое']},false)).toBe(400);
  expect(await send(key,intent,answers,false)).toBe(200);
  expect(await send(key,intent,answers,false)).toBe(410);
  const rows=await db.query(`SELECT u.id, u.profession,u.material_channel,u.age,u.family_status,u.address_raw,q.transport,r.intake_intent
    FROM users u JOIN requests r ON u.id=r.user_id JOIN group_questionnaires q ON q.user_id=u.id AND q.request_id=r.id`);
  expect(rows.rows).toEqual([{id:user,profession:'Техник',material_channel:'max',age:'25-40',family_status:'В браке',address_raw:'Невский проспект',transport:'car',intake_intent:intent}]);
});

import { requestEmail,emailCoverage } from '../src/home-groups/emailAccess.js';

test.each(['user','person'])('по почте без MAX, %s: привязка и одноразовая ссылка',async kind=>{
  const coord=await seedCoordinator(db,'Тест',['Катализатор']);
  const person=kind==='person';
  const id=person?(await db.query("INSERT INTO persons(full_name,phone) VALUES ('Иван Тестов','+79001112233') RETURNING id")).rows[0].id:
    await seedUser(db,{platform:'telegram',id:'789'});
  if(!person) await db.query("UPDATE users SET phone='+79001112233',full_name='Иван Тестов' WHERE id=$1",[id]);
  await db.query('UPDATE coordinators SET '+(person?'person_id':'person_id=NULL,user_id')+'=$1 WHERE id=$2',[id,coord]);
  await db.query("INSERT INTO staff(login,email,full_name,role,coordinator_id,created_by) VALUES ('tester','test@example.org','Тест','admin',$1,'test')",[coord]);
  const messages:string[]=[];
  const request=requestEmail(db,{configured:true,send:async m=>{messages.push(m.text);}},'567');
  expect((await emailCoverage(db,'567')).linked).toBe(1);
  expect(await request('other@example.org','join')).toBe(202);
  expect(messages).toHaveLength(0);
  expect(await request('test@example.org','join')).toBe(202);
  expect(await request('test@example.org','join')).toBe(202);
  expect(messages).toHaveLength(1);
  const token=messages[0]!.match(/#(mail[a-f0-9]{64})/)![1]!;
  const submit=groupSurvey(db,'567');
  expect(await submit(token,'join',null,true)).toBe(200);
  const data={fio:['Иван Тестов'],address:['Невский проспект'],age:['25-40'],job:['Мастер'],channel:['email'],
    agree:['yes'],consent:['yes'],transport:['Пешком'],phone:['89001112233']};
  expect(await submit(token,'join',{...data,phone:['89001112244']},false)).toBe(409);
  expect(await submit(token,'join',{...data,email:['other@example.org']},false)).toBe(400);
  expect(await submit(token,'join',data,false)).toBe(200);
  expect(await submit(token,'join',data,false)).toBe(410);
  const rows=await db.query('SELECT user_id,person_id FROM requests');
  expect(rows.rows).toEqual([{user_id:person?null:id,person_id:person?id:null}]);
  expect((await new RequestsRepo(db).forDashboard())[0]?.transport).toBe('walk');
  expect((await db.query('SELECT person_ref,email FROM event_person_emails')).rows).toEqual([{person_ref:(person?'p':'u')+id,email:'test@example.org'}]);
  expect((await new RequestsRepo(db).forDashboard())[0]?.survey_fields).toContainEqual({label:'Анкета · Профессия',value:'Мастер'});
});

test.each([null,'transit'])('QR без дополнительных ответов сохраняет прежний транспорт %s',async transport=>{
  const user=await seedUser(db,{id:'567',platform:'max'});
  await db.query('UPDATE users SET transport=$1 WHERE id=$2',[transport,user]);
  const key=new URL(await webLink(db,origin,user,'join','+79001112233')).hash.slice(1);
  const send=groupSurvey(db,'567');
  const data={fio:['Тест Тестов'],address:['Невский проспект'],age:['25-40'],channel:['max'],agree:['yes']};
  expect(await send(key,'join',{...data,agree:[]},false)).toBe(400);
  expect(await send(key,'join',data,false)).toBe(200);
  expect((await db.query('SELECT transport FROM group_questionnaires')).rows).toEqual([{transport:null}]);
  expect((await new RequestsRepo(db).forDashboard())[0]?.transport).toBe(transport);
});

test('повторная анкета MAX сохраняет ответ отдельно от карточки и назначений', async () => {
  const fio = 'Иванов Иван Иванович';
  const user = await seedUser(db,{id:'567',platform:'max',fio,phone:'+79001112233'});
  await db.query("UPDATE users SET age='40-55',address_raw='Невский проспект' WHERE id=$1",[user]);
  const coord = await seedCoordinator(db,fio,['Катализатор']);
  await db.query('UPDATE coordinators SET user_id=$1 WHERE id=$2',[user,coord]);
  const repo = new RequestsRepo(db);
  const old = await repo.create(user,'join_group');
  await db.query('UPDATE requests SET responsible=$1 WHERE id=$2',[fio,old.id]);
  const key = new URL(await webLink(db,origin,user,'join','+79001112233')).hash.slice(1);
  const submit = groupSurvey(db,'567');
  const receipt = {};
  expect(await submit(key,'join',null,true,receipt)).toBe(200);
  expect(receipt).toMatchObject({profile:{fio,age:'40-55',address:'Невский проспект'}});
  const data={transport:['На машине'],job:['Тест'],fio:['Тест Тестович'],address:['Улица Садовая'],age:['25-40'],channel:['max'],agree:['yes']};
  expect(await submit(key,'join',data,false)).toBe(200);
  expect((await db.query('SELECT name FROM coordinators WHERE id=$1',[coord])).rows[0].name).toBe(fio);
  expect((await db.query('SELECT profession,transport FROM users WHERE id=$1',[user])).rows[0])
    .toEqual({profession:null,transport:null});
  const retry = new URL(await webLink(db,origin,user,'join','+79001112233')).hash.slice(1);
  expect(await submit(retry,'join',data,false)).toBe(200);
  expect((await db.query('SELECT previous_questionnaire FROM request_repeats ORDER BY id DESC LIMIT 1')).rows[0]
    .previous_questionnaire.fields.job).toEqual(['Тест']);
  const all = await repo.forDashboard();
  expect(all.find(r=>r.id===old.id)?.responsible).toBe(fio);
  expect(all).toHaveLength(1);
  expect(all.find(r=>r.id===old.id)).toMatchObject({profile_review:true,fio,age:'40-55',address:'Невский проспект',
    raw:{fio:'Тест Тестович',age:'25-40',address:'Улица Садовая'}});
});
