import { reuseJoin } from '../repeatJoin.js';
import { hasStreet } from '../../core/street.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { mdgRequestType, type Draft, type ProfilePatch } from '../../core/fsm.js';
import { RequestsRepo, type RequestInput, type RequestWithUser } from '../../db/repos/requests.repo.js';
import { UsersRepo, type ManualRegistrationInput, type UserRow } from '../../db/repos/users.repo.js';
import type { IntakeCampaign } from '../contracts.js';
import { moscowDate } from './contracts.js';
import { resolveIdentity, verifyAccount, type IdentityDecision, type RequestOwner } from './requestIdentity.js';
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
  const update = () => source === 'manual'
    ? fillCard(client, { id: user, kind: 'user' }, draft, true)
    : new UsersRepo(client).savePatch(user, draft);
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
      await update();
      await client.query(
        'INSERT INTO event_surveys (registration_id, schema_version, source, answers) VALUES ($1,1,$2,$3)', [prior.id, source, JSON.stringify(draft)],
      );
    }
    if (draft.mdgStatus === 'join') {
      const priorId = await reuseJoin(client, { user, person: null, program, actor: source, source: source === 'bot' ? 'бот' : 'стойка', answers: draft });
      if (!priorId) {
        const request = await new RequestsRepo(client).create(user, 'join_group', undefined, source === 'manual' ? 'ui' : 'бот',
          { program, registration: prior.id }, 'join');
        return { id: user, number: prior.registration_no, request, created: false };
      }
    }
    return { id: user, number: prior.registration_no, request: null, created: false };
  }

  await update();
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
  if (type === 'join_group') {
    const priorId = await reuseJoin(client, { user, person: null, program, actor: source, source: source === 'bot' ? 'бот' : 'стойка', answers: draft });
    if (priorId) return { id: user, number, request: null, created: true };
  }
  const request = type ? await requests.create(user, type, undefined, source === 'manual' ? 'ui' : 'бот', { program, registration: id }) : null;
  if (request && type === 'lead_group') {
    await client.query(
      `UPDATE requests SET status = 'Аннулирована', cancel_reason = 'Заменена новой заявкой',
         replaced_by_request_id = $2, handled_by = 'кампания', handled_at = now()
       WHERE user_id = $1 AND id <> $2 AND type = $4 AND archived_at IS NULL
         AND status NOT IN ('Исполнена', 'Аннулирована') AND event_program_id IS DISTINCT FROM $3
         AND EXISTS (SELECT 1 FROM event_surveys s
           WHERE s.registration_id = requests.event_registration_id AND s.answers->>'mdgStatus' = $5)`,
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
  | { source: 'manual'; actor: string; form: ManualRegistrationInput; verifiedOwner?: string; decision?: IdentityDecision }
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

async function intakeOwner(client: PoolClient, input: Intake): Promise<RequestOwner> {
  if (input.source === 'bot') {
    const id = await canonicalEventUser(client, input.userId);
    if (input.draft.phone) await verifyAccount(client, { fio: input.draft.fio ?? '', phone: input.draft.phone }, 'u' + id, true);
    return { id, kind: 'user' };
  }
  const { form } = input;
  if (input.verifiedOwner) {
    await verifyAccount(client, form, input.verifiedOwner, false);
    return { id: Number(input.verifiedOwner.slice(1)), kind: input.verifiedOwner.startsWith('u') ? 'user' : 'person' };
  }
  const candidate = await resolveIdentity(client, form, input.decision);
  if (candidate) return candidate;
  const { rows } = await client.query<{ id: number }>(
    `INSERT INTO users (platform, platform_user_id, chat_id, full_name, phone, registered_by, consent_at)
     VALUES ('telegram', $1, '', $2, $3, $4, now()) RETURNING id`,
    ['manual:' + randomUUID(), form.fio, form.phone, input.actor],
  );
  return { id: rows[0]!.id, kind: 'user' };
}

// Дополняем только пустые поля. Смена номера и правка уже проверенных данных требуют отдельного действия.
async function fillCard(client: PoolClient, owner: RequestOwner, form: Partial<ManualRegistrationInput>, registration: boolean) {
  const values = [owner.id, form.age, form.location, form.schedule, form.address, form.hobby, form.profession, form.family, form.comment];
  const saved = owner.kind === 'person' ? await client.query(
    `UPDATE persons SET age=coalesce(age,$2), place=coalesce(place,$3), schedule=coalesce(schedule,$4),
       address=coalesce(address,$5), hobby=coalesce(hobby,$6), profession=coalesce(profession,$7),
       family_status=coalesce(family_status,$8), note=coalesce(note,$9)
     WHERE id=$1 AND archived_at IS NULL`, values,
  ) : await client.query(
    `UPDATE users SET age=coalesce(age,$2), location=coalesce(location,$3), schedule_raw=coalesce(schedule_raw,$4),
       address_raw=coalesce(address_raw,$5), hobby=coalesce(hobby,$6), profession=coalesce(profession,$7),
       family_status=coalesce(family_status,$8), admin_comment=coalesce(admin_comment,$9),
       preferred_contact=coalesce(preferred_contact,$10), church=coalesce(church,$11), mdg_status=coalesce(mdg_status,$12),
       leader_name=coalesce(leader_name,$13), intake_at=CASE WHEN $14 THEN coalesce(intake_at,now()) ELSE intake_at END
     WHERE id=$1`, [...values, form.preferredContact, form.church, form.mdgStatus, form.leaderName, registration],
  );
  if (!saved.rowCount) throw new EventError(409, 'Карточка изменилась. Сверьте данные перед отправкой.');
  if (owner.kind === 'user' && (form.schedule || form.address)) await client.query('SELECT sync_potential_group($1)', [owner.id]);
}

async function updateOwner(client: PoolClient, owner: RequestOwner, input: Intake, answers: ProfilePatch) {
  if (input.source === 'manual') {
    await fillCard(client, owner, input.form, true);
    return;
  }
  const { rows: [current] } = await client.query(
    `UPDATE users SET intake_at = coalesce(intake_at, now()) WHERE id = $1
     RETURNING full_name, age, address_raw, location, schedule_raw`, [owner.id]);
  const patch = { ...answers };
  // Новые ответы видны в исходной заявке. Сохраняем уже проверенные данные карточки.
  if (current.full_name?.trim() && answers.fio &&
      current.full_name.trim().toLowerCase() !== answers.fio.trim().toLowerCase()) return;
  if (current.age?.trim()) delete patch.age;
  if (current.address_raw && hasStreet(current.address_raw)) delete patch.address;
  if (current.location?.trim()) delete patch.location;
  if (current.schedule_raw?.trim()) delete patch.schedule;
  await new UsersRepo(client).savePatch(owner.id, patch);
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

  /** До создания заявки проверяем совпадения и связываем её с выбранной карточкой в той же транзакции. */
  async dashboardRequest(input: RequestInput, decision?: IdentityDecision): Promise<number> {
    return (await this.submitDashboardRequest(input, decision, 'дашборд')).id;
  }

  async submitDashboardRequest(input: RequestInput, decision: IdentityDecision | undefined, actor: string) {
    return eventTransaction(this.db, async (client) => {
      const requests = new RequestsRepo(client);
      await client.query("SELECT pg_advisory_xact_lock_shared(hashtext('event_program_create'))");
      const campaign = input.type === 'question' || input.status === 'Аннулирована' ? null : await currentIntakeCampaign(client, true);
      let owner = await resolveIdentity(client, input, decision);
      if (!owner) {
        const { rows } = await client.query<{ id: number }>(
          "INSERT INTO persons(full_name, phone, created_by) VALUES ($1,$2,'заявка') RETURNING id",
          [input.fio, input.phones?.[0] ?? input.phone],
        );
        owner = { kind: 'person', id: rows[0]!.id };
      }
      await fillCard(client, owner, {
        age: input.age ?? undefined, location: input.place ?? undefined,
        address: input.street ?? undefined, schedule: input.schedule ?? undefined,
        hobby: input.hobby ?? undefined, profession: input.profession ?? undefined, family: input.family ?? undefined,
      }, false);
      const user = owner.kind === 'user' ? owner.id : null;
      const person = owner.kind === 'person' ? owner.id : null;
      const registration = campaign ? await ensureRegistration(client, campaign.id, user, person, 'manual') : null;
      if (input.type === 'join_group' && !['Исполнена','Аннулирована'].includes(input.status)) {
        const priorId = await reuseJoin(client, { user, person, program: campaign?.id ?? null, actor,
          source: 'координатор', answers: input });
        if (priorId) {
          // Сохраняем внесённые координатором тексты раздельно, включая оба значения при повторе.
          await client.query(
            `UPDATE requests SET note=nullif(concat_ws(E'\\n',nullif(note,''),nullif($2,'')),''),
               extra=nullif(concat_ws(E'\\n',nullif(extra,''),nullif($3,'')),'') WHERE id=$1`,
            [priorId, input.note, input.extra]);
          return { id: priorId, repeated: true };
        }
      }
      const id = await requests.createFromDashboard(input, owner);
      if (!campaign || !registration) return { id, repeated: false };
      await client.query(
        'UPDATE requests SET event_program_id = $2, event_registration_id = $3 WHERE id = $1',
        [id, campaign.id, registration.id],
      );
      return { id, repeated: false };
    });
  }

  async intake(input: Intake, transaction?: PoolClient): Promise<IntakeReceipt & { request: RequestWithUser | null }> {
    if (!/^[\w:-]{1,128}$/.test(input.submissionKey)) {
      throw new EventError(400, 'Не удалось определить отправку. Откройте форму заново.');
    }
    const scope = input.source === 'manual' ? 'desk:' + input.actor : 'bot:' + String(input.userId);
    const answers = answersFor(input);
    const fingerprint = createHash('sha256').update(JSON.stringify({
      answers, decision: input.source === 'manual' ? input.decision : undefined, campaignOnly: Boolean(input.campaignOnly), groupName: input.groupName,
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
      const requests = new RequestsRepo(client);
      const priorId = intent === 'join' ? await reuseJoin(client, {
        user: userId, person: personId, program: campaign?.id ?? null,
        actor: input.source === 'manual' ? input.actor : 'бот',
        source: input.submissionKey.startsWith('web:') || input.submissionKey.startsWith('mail:') ? 'анкета' :
          input.source === 'manual' ? 'стойка' : 'бот',
        answers,
      }) : null;
      const request = priorId ? await requests.findById(priorId) : intent ? await requests.create(
        userId, intent === 'join' ? 'join_group' : 'lead_group', intent === 'join' ? input.groupName : undefined,
        input.source === 'manual' ? 'ui' : 'бот', event, intent, personId,
      ) : null;
      if (request) {
        const { fio, phone, age, location, address, schedule } = answers;
        await client.query('UPDATE requests SET intake_snapshot=$2, intake_intent=coalesce(intake_intent,$3) WHERE id=$1',
          [request.id, JSON.stringify(input.source === 'manual' ? input.form : { fio, phone, age, location, address, schedule }), intent]);
      }
      if (input.source === 'manual') {
        await client.query(
          `INSERT INTO audit_log (actor, service, action, entity_type, entity_id, after)
           VALUES ($1, 'home-groups', 'registration.create', $2, $3, $4::jsonb)`,
          [input.actor, owner.kind, id, JSON.stringify({ registrationNo: number, requestId: request?.id ?? null, identityChoice: input.decision?.choice })],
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

  async joinFromMenu(user: number, text?: string) {
    return eventTransaction(this.db, async (client) => {
      const owner = await canonicalEventUser(client, user);
      const priorId = await reuseJoin(client, { user: owner, person: null, program: null, actor: 'бот', source: 'бот', answers: { text } });
      return priorId ? null : new RequestsRepo(client).create(owner, 'join_group', text);
    });
  }

  async bot(program: string, user: number, draft: Draft) {
    return eventTransaction(this.db, async (client) => {
      await assertOpen(client, program);
      const { consent: _consent, followUp: _followUp, followUpAt: _followUpAt, phoneAttempts: _attempts, eventProgramId: _program, ...answers } = draft;
      const id = await canonicalEventUser(client, user);
      if (answers.phone) await verifyAccount(client, { fio: answers.fio ?? '', phone: answers.phone }, 'u' + id, true);
      return register(client, program, id, answers, 'bot');
    });
  }

  async manual(program: string, form: ManualRegistrationInput, actor: string) {
    return eventTransaction(this.db, async (client) => {
      await assertOpen(client, program);
      const candidate = await resolveIdentity(client, form);
      if (candidate?.kind === 'person') throw new EventError(409, 'Продолжите в форме регистрации на портале домашних групп.');
      const user = candidate?.id ?? (await client.query<{ id: number }>(
        `INSERT INTO users (platform, platform_user_id, chat_id, full_name, phone, registered_by, consent_at)
         VALUES ('telegram', $1, '', $2, $3, $4, now()) RETURNING id`, ['manual:' + randomUUID(), form.fio, form.phone, actor],
      )).rows[0]!.id;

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
