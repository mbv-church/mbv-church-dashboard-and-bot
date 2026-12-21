import type { Pool, PoolClient } from 'pg';

/** Что роль значит для сервиса (см. миграцию 049): автоназначение заявок и отборы после личного входа. */
export type { TeamRoleKind } from '../../home-groups/contracts.js';
import type { TeamRoleKind } from '../../home-groups/contracts.js';

export interface CoordinatorRow {
  id: number;
  name: string;
  /** Роли человека словами через запятую, по алфавиту, — для показа. */
  role: string;
  /** Ссылки на роли в справочнике `team_roles` (миграция 049): ролей у человека бывает несколько. */
  role_ids: number[];
  /** Смыслы его ролей без повторов: у «Координатора малых групп» и «Распределителя» сразу — оба. */
  role_kinds: TeamRoleKind[];
  source: string;
  /** Человек из «Людей» (миграция 056): «u12» — регистрация, «p7» — карточка; null — связи нет (не должно быть). */
  person_key: string | null;
  /** Телефон этого человека: у участника команды своего телефона нет, он берётся из «Людей». */
  phone: string | null;
}

/** Ссылка на человека из «Людей»: регистрация или карточка. Человек из заявки сначала получает карточку (см. manage). */
export type CoordinatorPersonRef = { userId: number } | { personId: number };

/**
 * Роль — ссылка на справочник (`{ id }`, так выбирает новый интерфейс) или название (`{ name }`: старый дашборд и
 * перенос таблицы церкви, где роль пишут словами; незнакомое название заводится в справочнике).
 */
export type RoleRef = { id: number } | { name: string };

export interface CoordinatorInput {
  name: string;
  /** Хотя бы одна роль; повторы не страшны. */
  roles: RoleRef[];
  /**
   * Человек из «Людей» (новый интерфейс выбирает его, имя — его ФИО). Нет — старый дашборд или перенос таблицы
   * пишут имя словами: при заведении человека по имени находит триггер миграции 056.
   */
  person?: CoordinatorPersonRef;
}

/** Этот человек уже есть в команде: второй строки на него не бывает (уникальные индексы миграции 056). */
export class CoordinatorTakenError extends Error {
  constructor() {
    super('Этот человек уже есть в команде.');
  }
}

/** Строка координатора вместе с ролями: роли живут в `coordinator_roles`, а не текстом в самой строке. */
const COLUMNS = `c.id::int AS id, c.name, coalesce(coordinator_role_names(c.id), '') AS role,
  ARRAY(SELECT cr.role_id::int FROM coordinator_roles cr JOIN team_roles r ON r.id = cr.role_id
         WHERE cr.coordinator_id = c.id ORDER BY r.name) AS role_ids,
  ARRAY(SELECT DISTINCT r.kind FROM coordinator_roles cr JOIN team_roles r ON r.id = cr.role_id
         WHERE cr.coordinator_id = c.id AND r.kind IS NOT NULL ORDER BY r.kind) AS role_kinds,
  c.source,
  CASE WHEN c.user_id IS NOT NULL THEN 'u' || c.user_id WHEN c.person_id IS NOT NULL THEN 'p' || c.person_id END AS person_key,
  COALESCE((SELECT u.phone FROM users u WHERE u.id = c.user_id), (SELECT p.phone FROM persons p WHERE p.id = c.person_id)) AS phone`;

export class CoordinatorsRepo {
  constructor(private readonly db: Pool) {}

  async listActive(): Promise<CoordinatorRow[]> {
    const { rows } = await this.db.query<CoordinatorRow>(
      `SELECT ${COLUMNS} FROM coordinators c
        WHERE c.archived_at IS NULL ORDER BY role, c.name`,
    );
    return rows;
  }

  /** Заведение из дашборда: тот же человек может числиться и координатором группы,
   *  и ответственным по заявке — это один и тот же список людей на обе роли. */
  async create(input: CoordinatorInput, source: 'ui' | 'бот' | 'таблица' = 'ui'): Promise<CoordinatorRow> {
    const created = await this.inTransaction(async (c) => {
      const { rows } = await c.query<{ id: number }>(
        'INSERT INTO coordinators (name, source, user_id, person_id) VALUES ($1, $2, $3, $4) RETURNING id::int AS id',
        [input.name, source, ...refColumns(input.person)],
      );
      await setRoles(c, rows[0]!.id, input.roles);
      return byId(c, rows[0]!.id);
    });
    return created!;
  }

  /** Правка переводит строку из выгрузки под управление дашборда — как у групп и заявок. */
  async update(id: number, input: CoordinatorInput): Promise<CoordinatorRow | null> {
    return this.inTransaction(async (c) => {
      const { rowCount } = await c.query(
        `UPDATE coordinators SET name = $2, source = CASE WHEN source = 'таблица' THEN 'ui' ELSE source END
          WHERE id = $1 AND archived_at IS NULL`,
        [id, input.name],
      );
      if (!rowCount) return null;
      await setRoles(c, id, input.roles);
      return byId(c, id);
    });
  }

  async findActive(id: number): Promise<CoordinatorRow | null> {
    const { rows } = await this.db.query<CoordinatorRow>(
      `SELECT ${COLUMNS} FROM coordinators c WHERE c.id = $1 AND c.archived_at IS NULL`, [id],
    );
    return rows[0] ?? null;
  }

  /** Подписи заявок и групп обновляет триггер по ID координатора (090). */
  async rename(id: number, input: CoordinatorInput): Promise<CoordinatorRow | null> {
    return this.inTransaction(async (c) => {
      const before = await c.query<{ name: string }>(
        'SELECT name FROM coordinators WHERE id = $1 AND archived_at IS NULL FOR UPDATE', [id],
      );
      if (!before.rows[0]) return null;
      await c.query(
        `UPDATE coordinators SET name = $2, source = CASE WHEN source = 'таблица' THEN 'ui' ELSE source END WHERE id = $1`,
        [id, input.name],
      );
      if (input.person) {
        await c.query('UPDATE coordinators SET user_id = $2, person_id = $3 WHERE id = $1', [id, ...refColumns(input.person)]);
      }
      await setRoles(c, id, input.roles);
      return byId(c, id);
    });
  }

  /** Мягкое удаление: пропадает из дашборда, но остаётся в базе. */
  async archive(id: number): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE coordinators SET archived_at = now() WHERE id = $1 AND archived_at IS NULL`,
      [id],
    );
    return (rowCount ?? 0) > 0;
  }

  /** null из работы откатывает транзакцию: «не нашли» не должно оставлять половину правки. */
  private async inTransaction<T>(work: (c: PoolClient) => Promise<T | null>): Promise<T | null> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query(result === null ? 'ROLLBACK' : 'COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (isUniqueViolation(err, 'coordinators_user_unique') || isUniqueViolation(err, 'coordinators_person_unique')) {
        throw new CoordinatorTakenError();
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

const refColumns = (ref: CoordinatorPersonRef | undefined): [number | null, number | null] =>
  !ref ? [null, null] : 'userId' in ref ? [ref.userId, null] : [null, ref.personId];

const isUniqueViolation = (err: unknown, constraint: string): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505' && (err as { constraint?: string }).constraint === constraint;

async function byId(c: PoolClient, id: number): Promise<CoordinatorRow | null> {
  const { rows } = await c.query<CoordinatorRow>(`SELECT ${COLUMNS} FROM coordinators c WHERE c.id = $1`, [id]);
  return rows[0] ?? null;
}

/**
 * Роли человека целиком заменяются переданными. Роль словами находит или заводит `team_role_id` (миграция 049).
 * Ссылки и названия идут двумя массивами одной длины: в каждой паре заполнено что-то одно.
 */
async function setRoles(c: PoolClient, coordinatorId: number, roles: readonly RoleRef[]): Promise<void> {
  await c.query('DELETE FROM coordinator_roles WHERE coordinator_id = $1', [coordinatorId]);
  await c.query(
    `INSERT INTO coordinator_roles (coordinator_id, role_id)
     SELECT $1, COALESCE(x.id, team_role_id(x.name)) FROM unnest($2::bigint[], $3::text[]) AS x(id, name)
     ON CONFLICT DO NOTHING`,
    [coordinatorId, roles.map((r) => ('id' in r ? r.id : null)), roles.map((r) => ('id' in r ? null : r.name))],
  );
}
