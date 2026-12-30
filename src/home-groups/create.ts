import { decisionFrom, IdentityConflict } from './events/requestIdentity.js';
import { EventError } from './events/programs.js';
import type { EventRegistrations } from './events/registrations.js';
import { SCHEDULE_DAYS, SCHEDULE_TIMES, parseGroupForm, parseRequestForm } from '../dashboard/forms.js';
import { autoPlace, type Locate } from './locate.js';
import { ALL_DISTRICTS, ALL_GROUP_STATUSES, COMPOSITIONS, groupCode } from '../core/groups.js';
import { allChurchOptions } from '../core/churches.js';
import { GROUP_AGE_BUCKETS } from '../core/texts.js';
import { validGroupAge } from './groupAge.js';
import type { AuditRepo } from '../db/repos/audit.repo.js';
import type { CoordinatorsRepo } from '../db/repos/coordinators.repo.js';
import type { TeamRolesRepo } from '../db/repos/teamRoles.repo.js';
import type { GroupDirectionsRepo } from '../db/repos/groupDirections.repo.js';
import type { GroupInput, GroupsRepo, PersonRef } from '../db/repos/groups.repo.js';
import type { MembersRepo, PersonInput } from '../db/repos/members.repo.js';
import { REQUEST_STATUSES, type RequestsRepo, type RequestWithUser } from '../db/repos/requests.repo.js';
import type { ActionError, FormMeta } from './contracts.js';
import { PERSON_GONE, personRefOf } from './manage.js';

/**
 * Создание заявки и группы из «+ Создать». Проверки — те же функции, что у форм старого дашборда
 * (`src/dashboard/forms.ts`): правила ввода одни на оба интерфейса, а сообщения об ошибках уже по-русски.
 */
export type CreateOutcome = { ok: true; id: number } | ({ ok: false } & ActionError);

const bad = (message: string): CreateOutcome => ({ ok: false, error: 'bad_request', message });

/**
 * Направление из формы — одно из справочника (без учёта регистра); вернёт его название как в справочнике. Без проверки
 * незнакомое слово молча легло бы на основное направление (так `group_direction_id` принимает слова старого дашборда).
 */
export async function knownDirection(directions: Pick<GroupDirectionsRepo, 'list'>, name: string): Promise<string | null> {
  const key = name.trim().toLowerCase();
  return (await directions.list()).find((d) => d.name.trim().toLowerCase() === key)?.name ?? null;
}

export const UNKNOWN_DIRECTION = 'Такого направления нет в справочнике: обновите страницу и выберите направление снова.';

/** Отметка формы: «1» или «true» — да. */
export const flag = (form: URLSearchParams, name: string): boolean => ['1', 'true'].includes(form.get(name) ?? '');

/** Тело запроса → поля формы: объект строк, не слишком большой. */
export function fieldsToForm(body: unknown): URLSearchParams | string {
  if (typeof body !== 'object' || body === null) return 'Нужны поля формы.';
  const fields = (body as Record<string, unknown>)['fields'];
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) return 'Нужны поля формы.';
  const entries = Object.entries(fields as Record<string, unknown>);
  if (entries.length > 60) return 'Слишком много полей.';
  const form = new URLSearchParams();
  for (const [key, value] of entries) {
    if (typeof value !== 'string') return `Поле «${key.slice(0, 40)}» должно быть текстом.`;
    // Комментарии бывают длинными, но не бесконечными.
    if (value.length > 4000) return `Слишком длинный текст в поле «${key.slice(0, 40)}».`;
    form.set(key, value);
  }
  return form;
}

/** Карточка человека из ФИО и телефона, вписанных в форму группы. */
const cardOf = (fio: string, phone: string | null | undefined): PersonInput => ({ fio, phone: phone ?? null, age: null, place: null, note: null });

/** Район группы, у которой есть только адрес, а он не нашёлся на карте (тот же, что у групп из таблицы без района). */
/** Отказ «Создать группу по заявке» для «уже состою в группе». */
export const MEMBER_NO_GROUP =
  'Человек из этой заявки уже состоит в группе: группу по ней не заводят. Найдите его группу в разборе обращения; если не нашлась — уточните у него, кто ведущий.';

export const NO_DISTRICT = 'Не указан';

export function createRecordCreator(deps: {
  dashboardRequest?: EventRegistrations['submitDashboardRequest'];
  requests: Pick<RequestsRepo, 'createFromDashboard' | 'findById'>;
  groups: Pick<GroupsRepo, 'create' | 'requestLinkState' | 'linkToRequest' | 'archive' | 'personName' | 'setLinksIfEmpty' | 'hasLeaderLink' | 'personFromRequest' | 'personPhone'>;
  /** Карточки в «Людях» для ведущего и соведущего, вписанных в форму от руки. */
  persons: Pick<MembersRepo, 'createPerson'>;
  directions: Pick<GroupDirectionsRepo, 'list'>;
  audit: Pick<AuditRepo, 'write'>;
  /** Уведомление служителю о новой заявке; не должно бросать (см. `notifierFromEnv`). */
  notify?: (request: RequestWithUser) => Promise<void>;
  /** Район и метро по адресу новой группы (`locate.ts`). */
  locate?: Locate;
}) {
  /**
   * Ведущий и соведущий новой группы — люди из «Людей», как и при правке. Выбранный поиском (`leaderKey`) — ссылка на
   * него; вписанный от руки — новая карточка с этим ФИО и телефоном. Ведущий из заявки («Создать группу по заявке»)
   * уже связан `linkToRequest`, его не трогаем.
   */
  async function linkLeaders(groupId: number, value: GroupInput, picked: PersonRef | null, actor: string): Promise<void> {
    let leader: PersonRef | undefined;
    if (!(await deps.groups.hasLeaderLink(groupId))) {
      leader = picked ?? { kind: 'person', id: await deps.persons.createPerson(cardOf(value.leader, value.phone), actor) };
    }
    const coName = value.coLeader?.trim();
    const coLeader: PersonRef | undefined = coName
      ? { kind: 'person', id: await deps.persons.createPerson(cardOf(coName, value.coLeaderPhone), actor) }
      : undefined;
    await deps.groups.setLinksIfEmpty(groupId, leader, coLeader);
  }

  return {
    async request(body: unknown, actor: string): Promise<CreateOutcome> {
      const form = fieldsToForm(body);
      if (typeof form === 'string') return bad(form);
      const parsed = parseRequestForm(form);
      if (!parsed.ok) return bad(parsed.error);
      let id: number;
      const decision = decisionFrom(form);
      try {
        if (deps.dashboardRequest) {
          const result = await deps.dashboardRequest(parsed.value, decision, actor);
          id = result.id;
          if (result.repeated) return { ok: true, id };
        } else {
          id = await deps.requests.createFromDashboard(parsed.value);
        }
      } catch (error) {
        if (!(error instanceof EventError)) throw error;
        return { ok: false, error: 'conflict', message: error.message,
          ...(error instanceof IdentityConflict ? { identityReview: error.review } : {}) };
      }
      await deps.audit.write(actor, 'request.create', 'request', id, { type: parsed.value.type, status: parsed.value.status, ...(decision ? { identityChoice: decision.choice } : {}) });
      // Заявка, заведённая в интерфейсе, — тот же повод уведомить служителя, что и заявка из чата с ботом.
      const created = deps.notify ? await deps.requests.findById(id) : null;
      if (created) await deps.notify!(created);
      return { ok: true, id };
    },

    /**
     * Новая группа; с `sourceRequestId` — «Создать группу по заявке»: группа связывается с заявкой (`source_request_id`)
     * и с регистрацией человека как ведущего. По одной заявке — одна действующая группа.
     */
    async group(body: unknown, actor: string): Promise<CreateOutcome> {
      const form = fieldsToForm(body);
      if (typeof form === 'string') return bad(form);
      if (!validGroupAge(form.get('age'))) return bad('Укажите один диапазон возраста, например 21-45 или 45+.');
      // Ведущий из «Людей» — любой человек, в том числе уже ведущий другую группу. ФИО от руки для него не вписывают:
      // имя группы возьмём из его карточки, когда остальная форма пройдёт проверку (иначе отказ оставил бы карточку,
      // заведённую человеку из заявки).
      const picked = personRefOf(form.get('leaderKey') ?? '');
      if (picked === 'bad') return bad('Ведущего выбирают из справочника «Люди».');
      if (picked && picked.kind !== 'request' && (await deps.groups.personName(picked)) === null) return bad(PERSON_GONE);
      // Проверка формы требует ФИО ведущего; у выбранного оно из карточки и подставится ниже.
      if (picked && !form.get('leader')?.trim()) form.set('leader', '—');
      // Где группа: галочка «Онлайн-группа» — район «Онлайн»; иначе хватает адреса — район по нему поставит `autoPlace`
      // ниже, а не нашёлся — «Не указан» (служитель увидит и поправит). Без адреса и района группу не заводим.
      if (form.get('online') === '1') form.set('district', 'Онлайн');
      form.delete('online');
      if (!form.get('district')?.trim()) {
        if (!form.get('address')?.trim()) return bad('Впишите адрес (район и метро определятся по нему), выберите район или отметьте «Онлайн-группа».');
        form.set('district', NO_DISTRICT);
      }
      const parsed = parseGroupForm(form);
      if (!parsed.ok) return bad(parsed.error);
      const direction = await knownDirection(deps.directions, parsed.value.direction);
      if (!direction) return bad(UNKNOWN_DIRECTION);
      const rawRequest = form.get('sourceRequestId')?.trim() ?? '';
      if (rawRequest && !/^\d{1,15}$/.test(rawRequest)) return bad('Неверный номер заявки.');
      const requestId = rawRequest ? Number(rawRequest) : null;
      if (requestId !== null) {
        const state = await deps.groups.requestLinkState(requestId);
        if (state === 'missing') return { ok: false, error: 'not_found', message: 'Заявка не найдена: возможно, её удалили.' };
        // Ведущим новой группы стал бы человек из заявки, а он ходит в чужую группу. Так, не найдя группу по имени
        // ведущего с опечаткой, заводили вторую группу тому же ведущему.
        if (state === 'member') return { ok: false, error: 'conflict', message: MEMBER_NO_GROUP };
        if (state !== 'free') return { ok: false, error: 'conflict', message: `По этой заявке группа уже заведена: ${groupCode(state)}.` };
      }
      let leaderRef: PersonRef | null = null;
      if (picked) {
        leaderRef = picked.kind === 'request' ? await deps.groups.personFromRequest(picked.id, actor) : picked;
        const name = leaderRef && (await deps.groups.personName(leaderRef));
        if (!name) return bad(PERSON_GONE);
        // Имя и телефон в группе — из карточки: по телефону бот узнаёт ведущего, по имени группу ищут и сверяют.
        const phone = await deps.groups.personPhone(leaderRef!);
        Object.assign(parsed.value, { leader: name, phone, phones: phone ? [phone] : [] });
      }
      // source='ui': видно, откуда запись, и повторный перенос таблицы её не затирает.
      // Адрес задан — район и метро берём по нему: выбранный в форме район (или «Не указан») остаётся, только если адрес не нашёлся.
      const auto = await autoPlace(deps.locate, parsed.value.address, parsed.value.district);
      const created = await deps.groups.create(
        { ...parsed.value, ...auto, direction, doNotRefer: flag(form, 'doNotRefer'), chamber: flag(form, 'chamber') }, 'ui',
      );
      if (requestId !== null && !(await deps.groups.linkToRequest(created.id, requestId))) {
        // Пока заполняли форму, по той же заявке завели другую группу: эту убираем, чтобы не было двух.
        await deps.groups.archive(created.id);
        return { ok: false, error: 'conflict', message: 'По этой заявке только что завели другую группу: обновите страницу.' };
      }
      await linkLeaders(created.id, parsed.value, leaderRef, actor);
      await deps.audit.write(actor, 'group.create', 'group', created.id, {
        status: parsed.value.status, district: parsed.value.district, ...(requestId !== null ? { fromRequest: requestId } : {}),
      });
      // И в ленту заявки: по ней видно, что группа заведена, кем и когда.
      if (requestId !== null) await deps.audit.write(actor, 'request.group_created', 'request', requestId, { groupId: created.id });
      return { ok: true, id: created.id };
    },
  };
}

export type RecordCreator = ReturnType<typeof createRecordCreator>;

/** Ответ про малую группу в регистрации — подписи в третьем лице: форму заполняет служитель за человека. */
const MDG_STATUSES: FormMeta['mdgStatuses'] = [
  { value: 'open', label: 'хочет открыть Малую группу' },
  { value: 'home', label: 'может предоставить свой дом для Малой группы' },
  { value: 'join', label: 'хочет присоединиться к Малой группе' },
  { value: 'member', label: 'уже состоит в Малой группе' },
  { value: 'leader', label: 'ведёт Малую группу' },
];

const REQUEST_TYPES: FormMeta['requestTypes'] = [
  { value: 'join_group', label: 'Хочет в домашнюю группу' },
  { value: 'lead_group', label: 'Хочет открыть группу' },
  { value: 'question', label: 'Вопрос служителю' },
  { value: 'already_member', label: 'Уже состоит в группе' },
  { value: 'already_leader', label: 'Уже ведёт группу' },
];

/** Значения «Приём новых» — те же, что в таблице церкви и в форме старого дашборда. */
const OPEN_TO_NEW: FormMeta['openToNew'] = [
  { value: 'ДА', label: 'Да' },
  { value: 'НЕТ', label: 'Нет' },
  { value: 'По требованию', label: 'По требованию' },
];

/** Справочники форм: серверные списки, чтобы интерфейс не держал свою копию (в старом дашборде они дублировались). */
export function createFormMeta(deps: {
  defaultCapacity: number;
  coordinators: Pick<CoordinatorsRepo, 'listActive'>;
  teamRoles: Pick<TeamRolesRepo, 'list'>;
  directions: Pick<GroupDirectionsRepo, 'list'>;
  groups: Pick<GroupsRepo, 'forDashboard'>;
}): () => Promise<FormMeta> {
  return async () => {
    const team = await deps.coordinators.listActive();
    return {
      districts: [...ALL_DISTRICTS],
      groupDirections: (await deps.directions.list()).map((d) => d.name),
      groupStatuses: [...ALL_GROUP_STATUSES],
      compositions: [...COMPOSITIONS],
      requestStatuses: [...REQUEST_STATUSES],
      requestTypes: REQUEST_TYPES,
      ageGroups: [...GROUP_AGE_BUCKETS],
      coordinatorOptions: team.map(({id,name}) => ({id,name})),
      coordinators: team.map((c) => c.name),
      teamRoles: (await deps.teamRoles.list()).map((r) => ({ id: r.id, name: r.name })),
      scheduleDays: SCHEDULE_DAYS.map(({ value, label }) => ({ value, label })),
      scheduleTimes: SCHEDULE_TIMES.map(({ value, label }) => ({ value, label })),
      churches: allChurchOptions(),
      mdgStatuses: MDG_STATUSES,
      openToNew: OPEN_TO_NEW,
      defaultCapacity: deps.defaultCapacity,
      groups: (await deps.groups.forDashboard()).map((g) => ({ id: g.id, code: groupCode(g.id), leader: g.leader })),
    };
  };
}
