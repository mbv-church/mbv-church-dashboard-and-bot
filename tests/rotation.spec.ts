import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { Pool } from 'pg';
import { CampaignScheduler } from '../src/broadcast/scheduler.js';
import { createDeps, type Deps } from '../src/deps.js';
import type { Platform, PlatformName } from '../src/core/platform.js';
import { FakePlatform } from './helpers/fakePlatform.js';
import { seedUser, setupTestDb, truncateAll } from './helpers/testDb.js';

let db: Pool;
let deps: Deps;
let userId: number;

const schedule = { startDate: '2026-09-01', broadcastTime: '07:00', totalDays: 40, timezone: 'Europe/Moscow' };

beforeAll(async () => {
  db = await setupTestDb();
});

afterAll(async () => {
  await db.end();
});

beforeEach(async () => {
  await truncateAll(db);
  deps = createDeps({
    db,
    platforms: new Map<PlatformName, Platform>([['telegram', new FakePlatform('telegram')]]),
    admins: new Map([['telegram', ['999']]]),
    schedule,
    broadcastRate: 1000,
  });
  userId = await seedUser(db, { id: '100' });
});

/** Заявка с заданным возрастом в днях. */
async function seedRequest(daysAgo: number, status: 'Новая' | 'Исполнена' | 'Аннулирована'): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO requests (user_id, type, status, created_at)
     VALUES ($1, 'join_group', $2, now() - ($3 || ' days')::interval)
     RETURNING id`,
    [userId, status, daysAgo],
  );
  return rows[0]!.id;
}

const requestIds = async (): Promise<number[]> =>
  (await db.query<{ id: number }>('SELECT id FROM requests ORDER BY id')).rows.map((r) => r.id);

describe('хранение истории заявок', () => {
  test('при запуске, смене суток и перезапуске сохраняются даже старые заявки без кампании', async () => {
    const ids = [
      await seedRequest(400, 'Исполнена'),
      await seedRequest(400, 'Аннулирована'),
      await seedRequest(400, 'Новая'),
    ];
    let now = new Date('2026-08-20T09:00:00Z');
    const scheduler = new CampaignScheduler(deps, () => now);
    await scheduler.tick();
    expect(await requestIds()).toEqual(ids);

    now = new Date('2026-08-21T09:00:00Z');
    await scheduler.tick();
    await new CampaignScheduler(deps, () => now).tick();
    expect(await requestIds()).toEqual(ids);
  });
});
