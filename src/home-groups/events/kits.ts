import type { Pool, PoolClient } from 'pg';
import type { KitRow } from '../../db/repos/users.repo.js';
import { EventError, eventTransaction, lockEventProgram } from './programs.js';

export function eventKitCampaign(row: KitRow | EventKitRow): string | undefined {
  return isEventKit(row) ? `${row.campaign_title} (${row.campaign_year})` : undefined;
}

function isEventKit(row: KitRow | EventKitRow): row is EventKitRow {
  return 'campaign_id' in row;
}

export interface EventKitRow extends KitRow {
  campaign_title: string;
  campaign_year: string;
  campaign_id: string;
  issuance_open: boolean;
  owner_kind: 'user' | 'person';
}

// Номер определяет владельца однозначно, даже если совпадают числовые ID карточки и пользователя.
const OPEN = "p.archived_at IS NULL AND (clock_timestamp() AT TIME ZONE 'Europe/Moscow')::date BETWEEN p.registration_open AND p.end_date";
const KITS = `SELECT coalesce(r.user_id, r.person_id) AS id, r.registration_no,
    CASE WHEN r.user_id IS NULL THEN 'person' ELSE 'user' END AS owner_kind,
    coalesce(u.full_name, person.full_name) AS full_name, coalesce(u.phone, person.phone) AS phone,
    k.issued_at AS kit_issued_at, k.issued_by AS kit_issued_by,
    p.title AS campaign_title, to_char(p.start_date, 'YYYY') AS campaign_year, p.id AS campaign_id, (${OPEN}) AS issuance_open
  FROM event_registrations r LEFT JOIN users u ON u.id = r.user_id
  LEFT JOIN persons person ON person.id = r.person_id JOIN event_programs p ON p.id = r.program_id
  LEFT JOIN event_kit_issues k ON k.registration_id = r.id AND k.undone_at IS NULL
  WHERE p.deleted_at IS NULL AND p.kind = 'campaign'`;

export class EventKits {
  constructor(private readonly db: Pool) {}

  async find(no: number, db: Pool | PoolClient = this.db): Promise<EventKitRow | null> {
    const { rows } = await db.query<EventKitRow>(KITS + ' AND r.registration_no = $1', [no]);
    return rows[0] ?? null;
  }

  async latest(user: number): Promise<EventKitRow | null> {
    const { rows } = await this.db.query<EventKitRow>(KITS + ' AND r.user_id = $1 ORDER BY r.registered_at DESC, r.registration_no DESC LIMIT 1', [user]);
    return rows[0] ?? null;
  }

  async campaigns() {
    const { rows } = await this.db.query<{ id: string; label: string }>(
      `SELECT id, title || ' (' || to_char(start_date, 'DD.MM.YYYY') || ')'
         || CASE WHEN archived_at IS NOT NULL THEN ' · архив' ELSE '' END AS label
       FROM event_programs WHERE kind = 'campaign' AND deleted_at IS NULL
       ORDER BY (archived_at IS NULL) DESC, start_date DESC, id`,
    );
    return rows;
  }

  async hasUnimportedRegistrations(): Promise<boolean> {
    const result = await this.db.query(
      `SELECT 1 FROM users u WHERE u.registration_no IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM event_registrations r WHERE r.registration_no = u.registration_no) LIMIT 1`,
    );
    return result.rowCount === 1;
  }

  async stats(timeZone: string, campaign: string) {
    const { rows } = await this.db.query<{ registered: number; issued: number; issued_today: number }>(
      `SELECT count(r.id)::int AS registered, count(k.id)::int AS issued,
         count(k.id) FILTER (WHERE (k.issued_at AT TIME ZONE $1)::date = (now() AT TIME ZONE $1)::date)::int AS issued_today
       FROM event_programs p LEFT JOIN event_registrations r ON r.program_id = p.id
       LEFT JOIN event_kit_issues k ON k.registration_id = r.id AND k.undone_at IS NULL
       WHERE p.kind = 'campaign' AND p.id::text = $2 AND p.deleted_at IS NULL GROUP BY p.id`, [timeZone, campaign],
    );
    return rows[0] ?? null;
  }

  async issued(campaign: string, limit?: number): Promise<EventKitRow[]> {
    const { rows } = await this.db.query<EventKitRow>(
      KITS + ' AND p.id::text = $1 AND k.issued_at IS NOT NULL ORDER BY k.issued_at DESC, r.registration_no LIMIT $2',
      [campaign, limit ?? null],
    );
    return rows;
  }

  async search(words: string[], limit: number, campaign: string): Promise<EventKitRow[]> {
    const { rows } = await this.db.query<EventKitRow>(KITS + `
      AND p.id::text = $3 AND NOT EXISTS (
        SELECT 1 FROM unnest($1::text[]) word
        WHERE replace(lower(coalesce(u.full_name, person.full_name, '')), 'ё', 'е') NOT LIKE '%' || word || '%'
      )
      ORDER BY full_name, r.registered_at DESC LIMIT $2`, [words, limit, campaign]);
    return rows;
  }

  async set(no: number, userId: number, actor: string, issue: boolean) {
    return eventTransaction(this.db, async (client) => {
      const row = await this.find(no, client);
      if (!row || row.id !== userId) return null;
      await lockEventProgram(client, row.campaign_id, false);
      // За время ожидания блокировки кампанию могли архивировать или провести выдачу на соседней стойке.
      const current = await this.find(no, client);
      if (!current || current.id !== userId || current.owner_kind !== row.owner_kind) return null;
      if (issue && current.kit_issued_at) return { changed: false, row: current };
      if (issue && !current.issuance_open) {
        throw new EventError(409, `Выдача наборов для кампании «${eventKitCampaign(current)}» закрыта.`);
      }
      const change = issue ? await client.query(
        `INSERT INTO event_kit_issues (registration_id, issued_by)
         SELECT id, $2 FROM event_registrations WHERE registration_no = $1
         ON CONFLICT (registration_id) WHERE undone_at IS NULL DO NOTHING`, [no, actor],
      ) : await client.query(
        `UPDATE event_kit_issues k SET undone_at = now(), undone_by = $2
         FROM event_registrations r WHERE r.registration_no = $1 AND k.registration_id = r.id AND k.undone_at IS NULL`, [no, actor],
      );
      if (change.rowCount === 1) {
        await client.query(
          `INSERT INTO audit_log (actor, service, action, entity_type, entity_id, after)
           VALUES ($1, 'home-groups', $2, $3, $4, $5::jsonb)`,
          [actor, issue ? 'kit.issue' : 'kit.undo', current.owner_kind, userId, JSON.stringify({ registrationNo: no })],
        );
      }
      return { changed: change.rowCount === 1, row: (await this.find(no, client))! };
    });
  }
}
