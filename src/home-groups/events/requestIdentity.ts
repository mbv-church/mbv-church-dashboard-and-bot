import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { IdentityReview } from '../contracts.js';
import { maskPhone } from '../contactsAccess.js';
import { EventError } from './programs.js';

export type RequestOwner = { id: number; kind: 'user' | 'person' };
export type IdentityDecision = { choice: string; version: string };
type Match = IdentityReview['candidates'][number];
type Details = { fio: string; phone?: string | null; phones?: string[] };

export function decisionFrom(form: URLSearchParams): IdentityDecision | undefined {
  if (!form.has('identityVersion') && !form.has('identityChoice')) return undefined;
  return { choice: form.get('identityChoice') ?? '', version: form.get('identityVersion') ?? '' };
}

export class IdentityConflict extends EventError {
  constructor(readonly review: IdentityReview) {
    super(409, 'В справочнике есть похожие записи. Сверьте ФИО и телефон перед сохранением.');
  }
}

/** Все проверки и создание выполняются в одной транзакции. Защищаем также разные написания номера. */
async function matches(client: PoolClient, details: Details) {
  const params = [details.fio, [details.phone, ...(details.phones ?? [])]];
  await client.query(
    `SELECT pg_advisory_xact_lock(key) FROM (
       SELECT hashtextextended('event-intake-phone:' || person_phone_key(x), 0) AS key FROM unnest($2::text[]) x
       UNION SELECT hashtextextended('event-intake-name:' || person_name_key($1), 0)
       ORDER BY key
     ) keys WHERE key IS NOT NULL`, params,
  );
  const { rows } = await client.query<Match>(
    `SELECT ref, coalesce(fio, 'Без имени') AS fio, phone, age, place,
       phone_match AS "phoneMatch", name_match AS "nameMatch"
     FROM request_identity_matches($1,$2)
     ORDER BY phone_match DESC, name_match DESC, ref`, params,
  );
  return rows;
}

/** Профиль бота/портала не перепривязывается к другому человеку по ответам анкеты. */
export async function verifyAccount(client: PoolClient, details: Details, ref: string, bot: boolean) {
  const candidates = await matches(client, details);
  const owners = candidates.filter(c => c.phoneMatch);
  // Первую анкету с новым номером и существующим ФИО нужно сверить. Уже подтверждённый аккаунт
  // продолжает пользоваться собственной карточкой, даже если в справочнике есть однофамильцы.
  if (bot && owners.length === 0 && candidates.some(c => c.ref !== ref)) {
    const known = await client.query(
      `SELECT 1 FROM users u WHERE 'u'||u.id=$1 AND (registration_no IS NOT NULL OR intake_at IS NOT NULL
          OR EXISTS (SELECT 1 FROM event_registrations er WHERE er.user_id=u.id))`, [ref],
    );
    if (!known.rowCount) throw new EventError(409, 'Попросите координатора сверить ФИО и телефон перед регистрацией.');
  }
  if (owners.some(c => c.ref !== ref) || (!bot && (!owners.length || !owners[0]!.nameMatch))) {
    throw new EventError(409, bot
      ? 'Телефон связан с другой карточкой. Попросите координатора сверить данные.'
      : 'Телефон или ФИО не совпадают с карточкой портала. Обратитесь к координатору.');
  }
}

function owner(ref: string): RequestOwner {
  return { kind: ref.startsWith('u') ? 'user' : 'person', id: Number(ref.slice(1)) };
}

async function lockCandidate(client: PoolClient, details: Details, candidates: Match[], ref: string) {
  const target = owner(ref);
  const locked = await client.query(target.kind === 'user'
    ? 'SELECT id FROM users WHERE id=$1 FOR UPDATE'
    : 'SELECT id FROM persons WHERE id=$1 AND archived_at IS NULL FOR UPDATE', [target.id]);
  if (locked.rowCount && JSON.stringify(await matches(client, details)) === JSON.stringify(candidates)) return target;
  throw new EventError(409, 'Карточка изменилась. Проверьте данные и отправьте форму ещё раз.');
}

/** Нет совпадений — завести новую карточку. Окончательное решение сверяем повторно с текущими данными. */
export async function resolveIdentity(client: PoolClient, details: Details, decision?: IdentityDecision): Promise<RequestOwner | null> {
  const candidates = await matches(client, details);
  const phone = candidates.filter(c => c.phoneMatch);
  const exact = phone.length === 1 && phone[0]!.nameMatch ? phone[0] : undefined;
  if (exact || !candidates.length) {
    if (decision) throw new EventError(409, 'Состав совпадений изменился. Проверьте данные и отправьте форму ещё раз.');
    return exact ? lockCandidate(client, details, candidates, exact.ref) : null;
  }

  const version = createHash('sha256').update(JSON.stringify([details.fio, details.phone, details.phones, candidates])).digest('hex');
  if (decision?.version === version) {
    if (decision.choice === 'new') return null;
    const chosen = candidates.find(c => c.ref === decision.choice);
    if (chosen) return lockCandidate(client, details, candidates, chosen.ref);
  }
  throw new IdentityConflict({
    version, candidates: candidates.map(c => ({ ...c, phone: maskPhone(c.phone) })),
  });
}
