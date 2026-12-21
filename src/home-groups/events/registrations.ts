import { hasStreet } from '../../core/street.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { mdgRequestType, type Draft, type ProfilePatch } from '../../core/fsm.js';
import { RequestsRepo, type RequestInput, type RequestWithUser } from '../../db/repos/requests.repo.js';
import { UsersRepo, type ManualRegistrationInput, type UserRow } from '../../db/repos/users.repo.js';
import type { IntakeCampaign } from '../contracts.js';
import { moscowDate } from './contracts.js';
import { canonicalEventUser } from './identity.js';
import { EventError, eventTransaction, lockEventProgram } from './programs.js';

export async function managedCampaigns(db: Pool): Promise<boolean> {
  const { rows } = await db.query<{ enabled: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM event_programs WHERE kind = 'campaign') AS enabled",
  );
  return rows[0]!.enabled;
}

export function savedDraft(user: UserRow, session: Draft): Draft {
  return {
    ...session, consent: user.consent_at !== null,
    fio: user.full_name ?? undefined, phone: user.phone ?? undefined, church: user.church ?? undefined,
    mdgStatus: user.mdg_status ?? undefined, location: user.location ?? undefined,
    age: user.age ?? undefined, leaderName: user.leader_name ?? undefined,
    schedule: user.schedule_raw ?? undefined, address: user.address_raw ?? undefined,
    followUp: undefined, followUpAt: undefined,
  };
}

async function assertOpen(client: PoolClient, id: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock_shared(hashtext('event_program_create'))");
  await lockEventProgram(client, id);
  const { rowCount } = await client.query(
    `SELECT 1 FROM event_programs WHERE id = $1 AND kind = 'campaign'
      AND $2::date BETWEEN registration_open AND end_date`, [id, moscowDate()],
  );
  if (!rowCount) throw new EventError(409, 'Запись на эту кампанию закрыта.');
}

async function allocateNumber(client: PoolClient): Promise<number> {
  for (;;) {
    const { rows } = await client.query<{ no: number }>("SELECT nextval('registration_no_seq')::int AS no");
    const no = rows[0]!.no;
    const used = await client.query(
      'SELECT 1 FROM users WHERE registration_no = $1 UNION ALL SELECT 1 FROM event_registrations WHERE registration_no = $1', [no],
    );
    if (!used.rowCount) return no;
  }
}

async function register(client: PoolClient, program: string, user: number, draft: ProfilePatch & { hobby?: string; profession?: string; family?: string; comment?: string; preferredContact?: string }, source: 'bot' | 'manual') {
  const existing = await client.query<{ id: string; registration_no: number }>(
    'SELECT id, registration_no FROM event_registrations WHERE program_id = $1 AND user_id = $2', [program, user],
  );
  if (existing.rows[0]) {
    const prior = existing.rows[0];
    const snapshot = await client.query<{ changed: boolean }>(
      'SELECT answers IS DISTINCT FROM $2::jsonb AS changed FROM event_surveys WHERE registration_id = $1 ORDER BY submitted_at DESC, id DESC LIMIT 1',
      [prior.id, JSON.stringify(draft)],
    );
    if (snapshot.rows[0]?.changed ?? true) {
      await new UsersRepo(client).savePatch(user, draft);
      await client.query(
        'INSERT INTO event_surveys (registration_id, schema_version, source, answers) VALUES ($1,1,$2,$3)', [prior.id, source, JSON.stringify(draft)],
      );
    }
    return { id: user, number: prior.registration_no, request: null, created: false };
  }

  await new UsersRepo(client).savePatch(user, draft);
  const number = await allocateNumber(client);
  const registration = await client.query<{ id: string }>(
    `INSERT INTO event_registrations (program_id, user_id, registration_no, source)
     VALUES ($1,$2,$3,$4) RETURNING id`, [program, user, number, source],
  );
  const id = registration.rows[0]!.id;
  await client.query(
    'INSERT INTO event_surveys (registration_id, schema_version, source, answers) VALUES ($1, 1, $2, $3)', [id, source, JSON.stringify(draft)],
  );
  const type = mdgRequestType(draft.mdgStatus);
  const requests = new RequestsRepo(client);
  const request = type ? await requests.create(user, type, undefined, source === 'manual' ? 'ui' : 'бот', { program, registration: id }) : null;
  if (request && (type === 'join_group' || type === 'lead_group')) {
    await client.query(
      `UPDATE requests SET status = 'Аннулирована', cancel_reason = 'Заменена новой заявкой',
         replaced_by_request_id = $2, handled_by = 'кампания', handled_at = now()
       WHERE user_id = $1 AND id <> $2 AND type = $4 AND archived_at IS NULL
         AND status NOT IN ('Исполнена', 'Аннулирована') AND event_program_id IS DISTINCT FROM $3
         AND ($4 = 'join_group' OR EXISTS (SELECT 1 FROM event_surveys s
           WHERE s.registration_id = requests.event_registration_id AND s.answers->>'mdgStatus' = $5))`,
      [user, request.id, program, type, draft.mdgStatus],
    );
  }
  return { id: user, number, request, created: true };
}

export type IntakeIntent = 'join' | 'home' | 'lead' | 'open';

type Intake = {
  submissionKey: string;
  expectedCampaign: string | null;
  intent?: IntakeIntent;
  campaignOnly?: boolean;
  groupName?: string;
} & (
  | { source: 'manual'; actor: string; form: ManualRegistrationInput; verifiedOwner?: string }
  | { source: 'bot'; userId: number; draft: Draft }
);

interface IntakeReceipt {
  id: number;
  number: number | null;
  campaign: IntakeCampaign | null;
}

export async function currentIntakeCampaign(
  db: Pool | PoolClient, lock = false,
): Promise<IntakeCampaign | null> {
  const { rows } = await db.query<IntakeCampaign>(
    `SELECT id, title, end_date::text AS "lastDay" FROM event_programs
     WHERE kind = 'campaign' AND archived_at IS NULL AND deleted_at IS NULL
       AND (clock_timestamp() AT TIME ZONE 'Europe/Moscow')::date BETWEEN registration_open AND end_date
     ${lock ? 'FOR UPDATE' : ''}`,
  );
  return rows[0] ?? null;
}

type IntakeOwner = { id: number; kind: 'user' | 'person' };

async function intakeOwner(client: PoolClient, input: Intake): Promise<IntakeOwner> {
  const form = input.source === 'manual' ? input.form : input.draft;
  const linkedUser = input.source === 'bot' ? await canonicalEventUser(client, input.userId) : null;
  if (!form.phone && linkedUser !== null) return { id: linkedUser, kind: 'user' };
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('event-intake-phone:' || person_phone_key($1), 0))", [form.phone]);
  const matching = await client.query<IntakeOwner & { full_name: string | null }>(
    `SELECT DISTINCT c.id, c.full_name, 'user' AS kind FROM users u
     LEFT JOIN event_user_aliases a ON a.alias_user_id = u.id
     JOIN users c ON c.id = coalesce(a.canonical_user_id, u.id)
     WHERE person_phone_key(u.phone) = person_phone_key($1)
     UNION ALL
     SELECT id, full_name, 'person' FROM persons
     WHERE archived_at IS NULL AND person_phone_key(phone) = person_phone_key($1) LIMIT 2`, [form.phone],
  );
  const candidate = matching.rows[0];
  if (input.source === 'bot') {
    if (matching.rows.some((row) => row.kind !== 'user' || row.id !== linkedUser)) {
      throw new EventError(409, 'Телефон связан с другой карточкой. Попросите служителя сверить данные на стойке.');
    }
    return { id: linkedUser!, kind: 'user' };
  }
  if (input.verifiedOwner && (matching.rows.length !== 1 || !candidate ||
      (candidate.kind==='user'?'u':'p') + candidate.id !== input.verifiedOwner)) {
    throw new EventError(409, 'Телефон не совпадает с карточкой портала. Проверьте номер или обратитесь к координатору.');
  }
  if (matching.rows.length > 1 || (candidate && candidate.full_name?.trim().toLowerCase() !== input.form.fio.trim().toLowerCase())) {
    throw new EventError(409, 'Сверьте ФИО и телефон. По телефону найден другой человек или несколько карточек.');
  }
  if (candidate) return candidate;
  const { rows } = await client.query<{ id: number }>(
    `INSERT INTO users (platform, platform_user_id, chat_id, full_name, phone, registered_by, consent_at)
     VALUES ('telegram', $1, '', $2, $3, $4, now()) RETURNING id`,
    ['manual:' + randomUUID(), input.form.fio, input.form.phone, input.actor],
  );
  return { id: rows[0]!.id, kind: 'user' };
}

async function updateOwner(client: PoolClient, owner: IntakeOwner, input: Intake, answers: ProfilePatch) {
  if (owner.kind === 'person' && input.source === 'manual') {
    const form = input.form;
    const updated = await client.query(
      `UPDATE persons SET age = CASE WHEN $12 THEN coalesce(age,$2) ELSE coalesce($2,age) END, place = coalesce($3, place),
         schedule = coalesce($4, schedule), address = CASE WHEN $12 THEN coalesce(address,$5) ELSE coalesce($5,address) END,
         hobby = coalesce($6, hobby), profession = coalesce($7, profession),
         family_status = coalesce($8, family_status), note = coalesce($9, note)
       WHERE id = $1 AND archived_at IS NULL AND person_phone_key(phone) = person_phone_key($10)
         AND lower(btrim(full_name)) = lower(btrim($11))`,
      [owner.id, form.age, form.location, form.schedule, form.address, form.hobby, form.profession,
       form.family, form.comment, form.phone, form.fio, Boolean(input.verifiedOwner)],
    );
    if (!updated.rowCount) throw new EventError(409, 'Карточка изменилась. Сверьте данные перед отправкой.');
    return;
  }
  const { rows: [current] } = await client.query(
    `UPDATE users SET intake_at = coalesce(intake_at, now()) WHERE id = $1
     RETURNING full_name, age, address_raw, location, schedule_raw`, [owner.id]);
  const patch = { ...answers };
  if (input.source === 'bot' || input.verifiedOwner) {
    // Новые ответы видны в исходной заявке. Сохраняем уже проверенные данные карточки.
    if (current.full_name?.trim() && answers.fio &&
        current.full_name.trim().toLowerCase() !== answers.fio.trim().toLowerCase()) return;
    if (current.age?.trim()) delete patch.age;
    if (current.address_raw && hasStreet(current.address_raw)) delete patch.address;
    if (current.location?.trim()) delete patch.location;
    if (current.schedule_raw?.trim()) delete patch.schedule;
  }
  await new UsersRepo(client).savePatch(owner.id, patch);
  if (input.source === 'manual') {
    const { hobby, profession, family, comment, preferredContact } = input.form;
    await client.query(
      `UPDATE users SET hobby = coalesce($2,hobby), profession = coalesce($3,profession),
         family_status = coalesce($4,family_status), admin_comment = coalesce($5,admin_comment),
         preferred_contact = coalesce($6,preferred_contact) WHERE id = $1`,
      [owner.id, hobby, profession, family, comment, preferredContact],
    );
  }
}

function answersFor(input: Intake): ProfilePatch & { intakeIntent?: IntakeIntent } {
  if (input.source === 'manual') return { ...input.form, intakeIntent: input.intent };
  const { consent: _consent, followUp: _followUp, followUpAt: _followUpAt, phoneAttempts: _attempts, eventProgramId: _program, ...answers } = input.draft;
  return { ...answers, intakeIntent: input.intent };
}

function requestIntent(input: Intake, answers: ProfilePatch): IntakeIntent | undefined {
  if (input.intent) return input.intent;
  if (answers.mdgStatus === 'join' || answers.mdgStatus === 'home' || answers.mdgStatus === 'open') return answers.mdgStatus;
  return undefined;
}

// Вызывается после блокировки кампании, чтобы два канала не выдали разные номера.
async function ensureRegistration(
  client: PoolClient, program: string, userId: number | null, personId: number | null, source: 'bot' | 'manual',
) {
  const prior = await client.query<{ id: string; registration_no: number }>(
    'SELECT id, registration_no FROM event_registrations WHERE program_id = $1 AND person_ref = $2',
    [program, userId !== null ? 'u' + userId : 'p' + personId],
  );
  const row = prior.rows[0] ?? (await client.query<{ id: string; registration_no: number }>(
    `INSERT INTO event_registrations (program_id, user_id, person_id, registration_no, source)
     VALUES ($1,$2,$3,$4,$5) RETURNING id, registration_no`,
    [program, userId, personId, await allocateNumber(client), source],
  )).rows[0]!;
  return row;
}

export class EventRegistrations {
  constructor(private readonly db: Pool) {}

  /** Обычная форма «Создать заявку» связывает человека триггером после вставки. */
  async dashboardRequest(input: RequestInput): Promise<number> {
    return eventTransaction(this.db, async (client) => {
      const requests = new RequestsRepo(client);
      if (input.type === 'question' || input.status === 'Аннулирована') return requests.createFromDashboard(input);
      await client.query("SELECT pg_advisory_xact_lock_shared(hashtext('event_program_create'))");
      const campaign = await currentIntakeCampaign(client, true);
      const id = await requests.createFromDashboard(input);
      if (!campaign) return id;
      const { rows } = await client.query<{ user_id: number | null; person_id: number | null }>(
        'SELECT user_id, person_id FROM requests WHERE id = $1', [id],
      );
      const owner = rows[0]!;
      const user = owner.user_id === null ? null : await canonicalEventUser(client, owner.user_id);
      const registration = await ensureRegistration(client, campaign.id, user, owner.person_id, 'manual');
      await client.query(
        'UPDATE requests SET event_program_id = $2, event_registration_id = $3 WHERE id = $1',
        [id, campaign.id, registration.id],
      );
      return id;
    });
  }

  async intake(input: Intake, transaction?: PoolClient): Promise<IntakeReceipt & { request: RequestWithUser | null }> {
    if (!/^[\w:-]{1,128}$/.test(input.submissionKey)) {
      throw new EventError(400, 'Не удалось определить отправку. Откройте форму заново.');
    }
    const scope = input.source === 'manual' ? 'desk:' + input.actor : 'bot:' + String(input.userId);
    const answers = answersFor(input);
    const fingerprint = createHash('sha256').update(JSON.stringify({
      answers, campaignOnly: Boolean(input.campaignOnly), groupName: input.groupName,
    })).digest('hex');

    const run = async (client: PoolClient) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        JSON.stringify(['event-intake', scope, input.submissionKey]),
      ]);
      const { rows: receipts } = await client.query<{ fingerprint: string; result: IntakeReceipt }>(
        'SELECT fingerprint, result FROM event_intake_receipts WHERE scope = $1 AND submission_key = $2',
        [scope, input.submissionKey],
      );
      const receipt = receipts[0];
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) {
          throw new EventError(409, 'Эта отправка уже принята. Для нового обращения откройте новую форму.');
        }
        return { ...receipt.result, request: null };
      }

      await client.query("SELECT pg_advisory_xact_lock_shared(hashtext('event_program_create'))");
      const campaign = await currentIntakeCampaign(client, true);
      if ((campaign?.id ?? null) !== input.expectedCampaign) {
        throw new EventError(409, 'Условия участия изменились. Проверьте их и отправьте заполненную форму ещё раз.');
      }
      if (input.campaignOnly && !campaign) throw new EventError(409, 'Запись на эту кампанию закрыта.');

      const owner = await intakeOwner(client, input);
      const { id } = owner;
      const userId = owner.kind === 'user' ? id : null;
      const personId = owner.kind === 'person' ? id : null;
      await updateOwner(client, owner, input, answers);

      let event: { program: string; registration: string } | undefined;
      let number: number | null = null;
      if (campaign) {
        const row = await ensureRegistration(client, campaign.id, userId, personId, input.source);
        event = { program: campaign.id, registration: row.id };
        number = row.registration_no;
        await client.query(
          `INSERT INTO event_surveys (registration_id, schema_version, source, answers) VALUES ($1,1,$2,$3)`,
          [row.id, input.source, JSON.stringify({ ...answers, groupName: input.groupName })],
        );
      }

      const intent = requestIntent(input, answers);
      const request = intent ? await new RequestsRepo(client).create(
        userId, intent === 'join' ? 'join_group' : 'lead_group', intent === 'join' ? input.groupName : undefined,
        input.source === 'manual' ? 'ui' : 'бот', event, intent, personId,
      ) : null;
      if (request) {
        const { fio, phone, age, location, address, schedule } = answers;
        await client.query('UPDATE requests SET intake_snapshot=$2 WHERE id=$1',
          [request.id, JSON.stringify({ fio, phone, age, location, address, schedule })]);
      }
      if (input.source === 'manual') {
        await client.query(
          `INSERT INTO audit_log (actor, service, action, entity_type, entity_id, after)
           VALUES ($1, 'home-groups', 'registration.create', $2, $3, $4::jsonb)`,
          [input.actor, owner.kind, id, JSON.stringify({ registrationNo: number, requestId: request?.id ?? null })],
        );
      }
      const result = { id, number, campaign };
      await client.query(
        'INSERT INTO event_intake_receipts (scope, submission_key, fingerprint, result) VALUES ($1,$2,$3,$4)',
        [scope, input.submissionKey, fingerprint, JSON.stringify(result)],
      );
      return { ...result, request };
    };
    return transaction ? run(transaction) : eventTransaction(this.db, run);
  }

  async bot(program: string, user: number, draft: Draft) {
    return eventTransaction(this.db, async (client) => {
      await assertOpen(client, program);
      const { consent: _consent, followUp: _followUp, followUpAt: _followUpAt, phoneAttempts: _attempts, eventProgramId: _program, ...answers } = draft;
      return register(client, program, await canonicalEventUser(client, user), answers, 'bot');
    });
  }

  async manual(program: string, form: ManualRegistrationInput, actor: string) {
    return eventTransaction(this.db, async (client) => {
      await assertOpen(client, program);
      const matching = await client.query<{ id: number; full_name: string | null }>(
        "SELECT DISTINCT c.id,c.full_name FROM users u LEFT JOIN event_user_aliases a ON a.alias_user_id = u.id JOIN users c ON c.id = coalesce(a.canonical_user_id,u.id) WHERE person_phone_key(u.phone) = person_phone_key($1) ORDER BY c.id LIMIT 2", [form.phone],
      );
      const candidate = matching.rows[0];
      if (matching.rows.length > 1 || (candidate && candidate.full_name?.trim().toLowerCase() !== form.fio.trim().toLowerCase())) {
        throw new EventError(409, 'По этому телефону найден другой человек или несколько карточек. Сверьте данные перед регистрацией.');
      }
      const user = candidate?.id ?? (await client.query<{ id: number }>(
        `INSERT INTO users (platform, platform_user_id, chat_id, full_name, phone, registered_by, consent_at)
         VALUES ('telegram', $1, '', $2, $3, $4, now()) RETURNING id`, ['manual:' + randomUUID(), form.fio, form.phone, actor],
      )).rows[0]!.id;
      await client.query(
        'UPDATE users SET hobby = coalesce($2,hobby), profession = coalesce($3,profession), family_status = coalesce($4,family_status), admin_comment = coalesce($5,admin_comment), preferred_contact = coalesce($6,preferred_contact) WHERE id = $1',
        [user, form.hobby ?? null, form.profession ?? null, form.family ?? null, form.comment ?? null, form.preferredContact ?? null],
      );
      return register(client, program, user, {
        fio: form.fio, phone: form.phone, church: form.church ?? undefined,
        mdgStatus: form.mdgStatus ?? undefined, leaderName: form.leaderName ?? undefined,
        location: form.location ?? undefined, age: form.age ?? undefined, schedule: form.schedule ?? undefined,
        address: form.address ?? undefined, hobby: form.hobby, profession: form.profession, family: form.family,
        comment: form.comment, preferredContact: form.preferredContact,
      }, 'manual');
    });
  }
}
