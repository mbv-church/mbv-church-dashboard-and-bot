import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { seedUser, setupTestDb, truncateAll } from './helpers/testDb.js';
import { resolveAudience } from '../src/home-groups/events/audience.js';
import { linkEventIdentity } from '../src/home-groups/events/identity.js';
import type { EventMessage } from '../src/home-groups/events/message-contracts.js';
import { savePreference, validPreferenceEmail } from '../src/home-groups/events/preference.js';
import { eventTransaction } from '../src/home-groups/events/programs.js';

let db: Pool;
beforeAll(async () => { db = await setupTestDb(); });
beforeEach(async () => { await truncateAll(db); });
afterAll(async () => { await db?.end(); });

test('выбор относится к основной карточке, не дублирует материалы в MAX и сохраняет отписку', async () => {
  const user = await seedUser(db, { id: '120', platform: 'telegram' });
  const alias = await seedUser(db, { id: '140', platform: 'max', chatId: '150' });
  const ref = 'u' + user;
  await linkEventIdentity(db, { alias: 'u' + alias, canonical: ref, confirm: true }, 'тест');
  const recipients = (channel: 'max' | 'email') => resolveAudience(db, {
    channel, programId: null, audience: { scope: 'manual', roles: [], groups: [], include: [ref, 'u' + alias], exclude: [] },
  } as EventMessage);
  const set = (channel: 'max' | 'email', address?: string) =>
    eventTransaction(db, client => savePreference(client, alias, channel, address));
  expect(await recipients('max')).toMatchObject([{ personRef: ref, address: '140' }]);
  expect(validPreferenceEmail('a..b@example.org')).toBe(false);
  await expect(set('email', 'invalid')).rejects.toThrow();
  expect(await set('email', ' test@example.org ')).toEqual({ emailDisabled: false });
  expect(await recipients('email')).toMatchObject([{ personRef: ref, address: 'test@example.org', reason: null }]);
  expect(await recipients('max')).toMatchObject([{ personRef: ref, address: null }]);
  await set('max');
  expect(await recipients('email')).toMatchObject([{ personRef: ref, address: null }]);
  expect(await recipients('max')).toMatchObject([{ personRef: ref, address: '140' }]);
  await db.query('UPDATE event_person_emails SET disabled_at = now() WHERE person_ref = $1', [ref]);
  expect(await set('email', 'different@example.org')).toEqual({ emailDisabled: true });
  expect(await recipients('email')).toMatchObject([{ personRef: ref, address: null, reason: 'Письма отключены' }]);
  expect((await db.query('SELECT email FROM event_person_emails WHERE person_ref = $1', [ref])).rows[0].email).toBe('test@example.org');
});
