import type { PoolClient } from 'pg';

type RepeatInput = {
  user: number | null;
  person: number | null;
  program: string | null;
  actor: string;
  source: 'бот' | 'стойка' | 'координатор' | 'анкета' | 'закрытие группы';
  answers?: object;
  // При закрытии группы нужен новый подбор, а не возврат аннулированной заявки.
  onlyOpen?: boolean;
};

/** Вызвать в той же транзакции, что и создание, после проверки личности. Блокировка
 * по человеку сериализует и два первых одновременных обращения из разных каналов. */
export async function reuseJoin(client: PoolClient, input: RepeatInput): Promise<number | null> {
  const { user, person, program, source, actor } = input;
  if ((user === null) === (person === null)) throw new Error('Нужна одна подтверждённая карточка');
  const key = user === null ? 'p' + person : 'u' + user;
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('join:' || $1, 0))", [key]);
  const { rows } = await client.query<{ id: number; status: string; same: boolean }>(
    `SELECT id, status, event_program_id = $3 AS same FROM requests
      WHERE type='join_group' AND archived_at IS NULL
        AND (user_id=$1 OR person_id=$2)
      ORDER BY (status NOT IN ('Исполнена','Аннулирована')) DESC, created_at DESC, id DESC
      LIMIT 1 FOR UPDATE`, [user, person, program]);
  const prior = rows[0];
  if (!prior || prior.status === 'Исполнена') return null;
  const reopened = prior.status === 'Аннулирована';
  if (reopened && (!prior.same || input.onlyOpen)) return null;
  await client.query(
    `INSERT INTO request_repeats (request_id, program_id, previous_snapshot, previous_questionnaire, previous_reason, answers)
     SELECT r.id, $2, r.intake_snapshot, to_jsonb(q) - 'token_hash', r.cancel_reason, $3::jsonb
       FROM requests r LEFT JOIN group_questionnaires q ON q.request_id=r.id WHERE r.id=$1`,
    [prior.id, program, JSON.stringify(input.answers ?? {})]);
  await client.query(
    `UPDATE requests SET status=CASE WHEN $2 THEN 'В работе' ELSE status END,
       handled_by=CASE WHEN $2 THEN NULL ELSE handled_by END,
       handled_at=CASE WHEN $2 THEN NULL ELSE handled_at END,
       cancel_reason=CASE WHEN $2 THEN NULL ELSE cancel_reason END,
       origin=CASE WHEN origin='таблица' THEN 'ui' ELSE origin END
     WHERE id=$1`, [prior.id, reopened]);
  await client.query(
    `INSERT INTO audit_log (actor,service,action,entity_type,entity_id,after)
     VALUES ($1,'home-groups','request.repeat','request',$2,$3::jsonb)`,
    [actor, prior.id, JSON.stringify({ reopened, source })]);
  return prior.id;
}
