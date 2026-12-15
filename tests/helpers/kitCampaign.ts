import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { moscowDate } from '../../src/home-groups/events/contracts.js';
import { EventPrograms } from '../../src/home-groups/events/programs.js';

export async function createKitCampaign(db: Pool) {
  return new EventPrograms(db).create({
    key: randomUUID(), title: 'Кампания для проверки наборов', startDate: moscowDate(),
    registrationOpen: moscowDate(), previousId: null, previousVersion: null, cancelling: 0,
  });
}

export async function enrollForKit(db: Pool, campaign: string, user: number, number: number) {
  await db.query(
    "INSERT INTO event_registrations (program_id,user_id,registration_no,source) VALUES ($1,$2,$3,'manual')",
    [campaign, user, number],
  );
}
