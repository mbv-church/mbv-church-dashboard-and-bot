import type { Pool, PoolClient } from 'pg';
import { groupCode } from '../core/groups.js';
import { RequestsRepo } from '../db/repos/requests.repo.js';
import { eventTransaction } from './events/programs.js';
import { reuseJoin } from './repeatJoin.js';
import type { ActionOutcome } from '../db/repos/placement.repo.js';

class ChangedRoster extends Error {}

interface RosterRow {
  user_id: number | null;
  person_id: number | null;
  person_key: string;
  membership_key: string;
}

/** Завершение участия, подбор и изменение статуса неделимы. Ведущих не отвязываем. */
export async function closeGroup(
  db: Pool, id: number, actor: string, selection: unknown, save: (client: PoolClient) => Promise<boolean>,
): Promise<ActionOutcome> {
  if (!Array.isArray(selection) || selection.some(item =>
    !item || typeof item.key !== 'string' || typeof item.version !== 'string' || typeof item.match !== 'boolean')) {
    return { ok: false, error: 'bad_request', message: 'Откройте группу заново и проверьте состав перед закрытием.' };
  }
  const choices = new Map(selection.map(item => [item.key, item]));
  try {
    await eventTransaction(db, async client => {
      const group = await client.query("SELECT id FROM groups WHERE id=$1 AND archived_at IS NULL AND status <> 'Закрыта' FOR UPDATE", [id]);
      if (!group.rowCount) throw new ChangedRoster();
      const { rows } = await client.query<RosterRow>(
        'SELECT * FROM current_group_members WHERE group_id=$1 ORDER BY person_key', [id]);
      if (choices.size !== selection.length || choices.size !== rows.length ||
          rows.some(m => choices.get(m.person_key)?.version !== m.membership_key)) throw new ChangedRoster();

      const requests = new RequestsRepo(client);
      for (const m of rows) {
        const ended = await client.query<{ ok: boolean }>(
          "SELECT end_group_participation($1,$2,'Закрытие группы',$3,$4) AS ok",
          [id, m.person_key, actor, m.membership_key]);
        if (!ended.rows[0]?.ok) throw new ChangedRoster();
        if (!choices.get(m.person_key).match) continue;
        const existing = await reuseJoin(client, { user: m.user_id, person: m.person_id, program: null,
          actor, source: 'закрытие группы', answers: { groupId: id }, onlyOpen: true });
        const request = existing ?? (await requests.create(m.user_id, 'join_group', undefined, 'ui', undefined, 'join', m.person_id)).id;
        await client.query(
          `INSERT INTO audit_log (actor,service,action,entity_type,entity_id,after)
           VALUES ($1,'home-groups','request.from_closed_group','request',$2,$3::jsonb)`,
          [actor, request, JSON.stringify({ groupId: id, code: groupCode(id) })]);
      }
      if (!await save(client)) throw new ChangedRoster();
      await client.query(
        `INSERT INTO audit_log (actor,service,action,entity_type,entity_id,after)
         VALUES ($1,'home-groups','group.update','group',$2,$3::jsonb)`,
        [actor, id, JSON.stringify({ status: 'Закрыта', ended: rows.length, matching: selection.filter(m => m.match).length })]);
    });
    return { ok: true };
  } catch (err) {
    if (!(err instanceof ChangedRoster)) throw err;
    return { ok: false, error: 'conflict', message: 'Группа или её состав изменились. Обновите страницу и повторите выбор.' };
  }
}
