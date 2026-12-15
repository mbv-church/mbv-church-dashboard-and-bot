import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Pool } from 'pg';
import { seedUser, setupTestDb, truncateAll } from './helpers/testDb.js';
import { RequestsRepo } from '../src/db/repos/requests.repo.js';
import { createSurveyLink, groupSurvey } from '../src/home-groups/groupSurvey.js';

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
  const send = groupSurvey(db);
  expect(await send(key,'open',null,true)).toBe(410);
  expect(await send(key,'join',null,true)).toBe(200);
  for (const input of [{}, {days:['Bad']}, {unknown:['x']}, {job:['x'.repeat(501)]}]) {
    expect(await send(key,'join',input,false)).toBe(400);
  }
  const save = () => send(key,'join',{hobby:[' Шахматы ']},false);
  expect((await Promise.all([save(), save()])).sort()).toEqual([200,410]);
  const rows = await repo.forDashboard();
  expect(rows.find(x => x.id === a.id)?.survey_fields).toEqual([{label:'Анкета · Увлечения',value:'Шахматы'}]);
  expect(rows.find(x => x.id === b.id)?.survey_fields).toBeNull();
  const second = new URL((await createSurveyLink(db, origin, b.id, 'open'))!).hash.slice(1);
  await db.query("UPDATE group_questionnaires SET expires_at=now()-interval '1 minute'");
  expect(await send(second,'open',{days:['Пн']},false)).toBe(410);
});
