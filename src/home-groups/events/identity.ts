import type { Pool, PoolClient } from 'pg';
import { EventError, eventTransaction, record } from './programs.js';

export async function canonicalEventUser(db: Pool | PoolClient, user: number): Promise<number> {
  const { rows } = await db.query<{ canonical_user_id: number }>('SELECT canonical_user_id FROM event_user_aliases WHERE alias_user_id = $1', [user]);
  return rows[0]?.canonical_user_id ?? user;
}

export async function linkEventIdentity(db: Pool, body: unknown, actor: string) {
  const b = record(body);
  const alias = parse(b.alias);
  const canonical = parse(b.canonical);
  if (!alias || !canonical || alias === canonical || b.confirm !== true) throw new EventError(400, 'Выберите две разные проверенные карточки.');
  return eventTransaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('event_program_create'))");
    const accounts = await client.query<{ id: number }>(
      'SELECT id FROM users WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE', [[alias, canonical]],
    );
    if (accounts.rowCount !== 2) throw new EventError(404, 'Одна из карточек недоступна.');
    const { rows } = await client.query<{ same: boolean }>(
      `SELECT canonical_user_id = $2 AND alias_user_id = $1 AS same FROM event_user_aliases
       WHERE alias_user_id IN ($1,$2) OR canonical_user_id = $1`, [alias, canonical],
    );
    if (rows[0]?.same) return { ok: true };
    if (rows.length) throw new EventError(409, 'У карточек уже есть несовместимые связи.');
    const existing = await client.query(
      `SELECT 1 FROM event_registrations WHERE user_id = $1 UNION ALL SELECT 1 FROM event_person_emails WHERE person_ref = $2
       UNION ALL SELECT 1 FROM users WHERE id = $1 AND material_channel IS NOT NULL`,
      [alias, 'u' + alias],
    );
    if (existing.rowCount) throw new EventError(409, 'У присоединяемой карточки уже есть история или почтовый контакт. Сначала сверите данные.');
    await client.query('INSERT INTO event_user_aliases (alias_user_id,canonical_user_id,linked_by) VALUES ($1,$2,$3)', [alias, canonical, actor]);
    return { ok: true };
  });
}

function parse(ref: unknown): number | null {
  if (typeof ref !== 'string' || !/^u[1-9]\d{0,14}$/.test(ref)) return null;
  const id = Number(ref.slice(1));
  return Number.isSafeInteger(id) ? id : null;
}
