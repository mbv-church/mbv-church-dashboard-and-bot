import type { DashboardGroup } from '../../db/repos/groups.repo.js';
import type { MemberRow, Participations, PersonRow } from '../../db/repos/members.repo.js';
import type { StoredHint } from '../../db/repos/hints.repo.js';
import type { StrangeMarkRow } from '../../db/repos/strange.repo.js';
import type { RestorableProposal } from '../../db/repos/placement.repo.js';
import { groupTakesPeople } from '../plan/engine.js';
import { diffSnapshots, inputSnapshot, type InputSnapshot } from '../plan/signature.js';
import { streetName } from '../plan/street.js';
import { groupAgeFilterCategories } from '../plan/parse.js';
import { addressKey } from '../geocode.js';
import { gistOf } from '../reconcile/gist.js';
import { reconcileOf } from '../reconcile/plan.js';
import { baseHash, needsOf, anyNeed, scriptFactsOf, type AssistantCandidate, type RawBrief } from '../assistant/brief.js';
import type { ActivityRow, AuditRow } from '../../db/repos/audit.repo.js';
import type { DashboardRequest } from '../../db/repos/requests.repo.js';
import type { RegisteredParticipant } from '../../db/repos/users.repo.js';
import type { CoordinatorRow } from '../../db/repos/coordinators.repo.js';
import { ALL_DISTRICTS, groupCode, groupGender } from '../../core/groups.js';
import { genderFromFio } from '../../core/gender.js';
import { GENDER_BY_AI, type GenderRow } from '../../db/repos/genders.repo.js';
import type { RelativeRow } from '../../db/repos/relatives.repo.js';
import { pairKey, relativeHints, relativesByPerson } from '../relatives.js';
import { AGE_GROUPS } from '../../core/texts.js';
import { inputSignature } from '../plan/signature.js';
import { formatPhone } from '../../core/phone.js';
import { CONTACT_LABEL } from '../../core/csv.js';
import type { GroupDraftView } from '../contracts.js';
import type {
  Bucket, Candidate, Counters, CoordinatorItem, CoordinatorsView, GroupBrief, GroupItem, GroupsView,
  BotNotice, GenderInfo, GroupFitView, HealthItem, LogEntry, MatchingStatus, NoPlan, StrangeMark, DataChange, OriginalField, ParamInfo, RequestTableFields, PeopleView, PersonItem, Proposal, RequestItem, AssistantNote, AssistantReviewItem, GroupMember, OtherItem, OwnGroup, Pairs, PairItem, Prospects, ProspectItem, RequestsView, TeamView, TodayView,
} from '../contracts.js';
import type {
  Day, PlanEngineApi, PlanEntry, PlanEntryProposal, PlanGroup, PlanOutput, PlanRequest, ScoredGroup, Slot,
} from '../plan/types.js';
import { buildTeam } from './team.js';
import { addMonthsIso, daysSince, localIsoDate, validIsoDate } from './dates.js';

/** Уже загруженные строки: функция ниже ничего не читает из базы и не знает про сеть. */
export interface ViewsInput {
  groups: DashboardGroup[];
  requests: DashboardRequest[];
  participants: RegisteredParticipant[];
  coordinators: CoordinatorRow[];
  /** Группы, которые координатор уже отклонил для заявки (заявка → группы). Нет — значит, отказов не было. */
  rejectedGroups?: ReadonlyMap<number, readonly number[]>;
  /** Действия над заявками из журнала: показываются в ленте карточки. */
  audit?: readonly AuditRow[];
  /** Действия за неделю по людям (для сводки руководителя). */
  activity?: readonly ActivityRow[];
  /** Разбор помощника по заявкам (см. `request_hints`): подставляется там, где скрипт ничего не понял. */
  hints?: ReadonlyMap<number, StoredHint>;
  /** Метки «Странный человек»: ключ человека (u12, r345, p7) → кто и когда поставил. */
  strange?: ReadonlyMap<string, StrangeMarkRow>;
  /** Пол, поставленный вручную или по подсказке модели (миграция 055): ключ человека → пол. Остальным пол — из ФИО. */
  genders?: ReadonlyMap<string, GenderRow>;
  /** Родственники — связи между людьми (миграция 071); нет — связей нет. */
  relatives?: readonly RelativeRow[];
  /** Состав групп, внесённый вручную. */
  members?: readonly MemberRow[];
  participations?: Participations;
  /** Карточки людей, внесённые вручную. */
  persons?: readonly PersonRow[];
  /** Подключён ли помощник (есть ключ) и включён ли он в настройках. */
  assistant?: { available: boolean; enabled: boolean };
  /**
   * Накопленные предложения (заявка → группа и кто предложил). Они закрепляют выбор: движок
   * сохраняет группу, пока она остаётся доступной, и подбирает новые заявки вокруг неё.
   */
  activeProposals?: ReadonlyMap<number, { groupId: number | null; source: 'script' | 'agent' | 'manual'; inputHash?: string | null; inputSnapshot?: InputSnapshot | null }>;
  /**
   * Снятые автоматом предложения, которые вернутся, когда их группа снова примет людей (`PlacementRepo.restorableProposals`):
   * группу временно убрали из подбора — люди ушли в другие, открыли снова — вернулись те же.
   */
  restorable?: ReadonlyMap<number, readonly RestorableProposal[]>;
  /** Сколько человек утвердил сервис в группу после последней обратной связи ведущего. */
  placedNew?: ReadonlyMap<number, number>;
  /** Кэш координат адресов (ключ — `addressKey`); нет записи или null — адрес не геокодирован или не найден. */
  geo?: ReadonlyMap<string, { lat: number; lon: number } | null>;
  /** Настройки подбора: автоматический ли он и когда запускали в последний раз. */
  matching?: { auto: boolean; notify?: boolean; fioResend?: number; lastRun: MatchingStatus['lastRun'] };
  /** След сообщений в MAX после «Утвердить» (`placement_notices`), по порядку постановки. */
  notices?: readonly (BotNotice & { requestId: number; groupId: number; createdAt?: string })[];
}

/** Разбор удобного времени человека: что подходит и что нет. */
interface HumanWhen { days: Day[]; slot: Slot | null; avoidDays: Day[]; avoidSlots: Slot[] }

export interface ViewsOptions {
  /** Вместимость группы, пока в базе нет такой колонки (этап A). */
  defaultCapacity?: number;
  /** Пояс, в котором считаются «сегодня» и «дней назад». */
  timeZone?: string;
}

/** Всё, что отдают ручки API, посчитанное за один проход по одному снимку данных. */
export interface Views {
  team: TeamView;
  today: TodayView;
  requests: RequestsView;
  groups: GroupsView;
  people: PeopleView;
  coordinators: CoordinatorsView;
  /**
   * Черновики «Создать группу по заявке» (по номеру заявки): отдаются по одному, `GET /requests/:id/group-draft`, а
   * не вместе со списком — открывают их редко, а полей много.
   */
  groupDrafts: Map<number, GroupDraftView>;
  /** Окно «Другая группа»: оценка каждой группы для заявки «хочу в группу» (`GET /requests/:id/fit`); null — такой заявки нет. */
  groupFit: (requestId: number) => GroupFitView | null;
}

const DEFAULT_CAPACITY = 10;
const DEFAULT_TIME_ZONE = 'Europe/Moscow';

/** Статусы, после которых заявка в план не идёт (совпадает с `CLOSED_STATUSES` в репозитории). */
const DONE = 'Исполнена';
/** Сколько месяцев после открытия группа считается новой и сколько человек должно набраться к этому сроку, чтобы росток снялся, а не завял. */
const NEW_GROUP_MONTHS = 4;
const NEW_GROUP_MIN_PEOPLE = 3;
const CANCELLED = 'Аннулирована';

/** Порядок на экране «Заявки»: сначала то, что требует звонка. Отказов в списке нет. */
const BUCKET_ORDER: Partial<Record<Bucket, number>> = { callback: 0, ready: 1, human: 2, done: 3 };

/** Подписи корзин для строки «Заявка: …» в списке людей (как в прототипе, со строчной буквы). */
const BUCKET_NAMES: Record<Bucket, string> = {
  ready: 'готово к утверждению',
  callback: 'перезвонить',
  human: 'нужна помощь в сопоставлении',
  done: 'утверждено',
  cancelled: 'отказ',
};

const MDG_LABELS: Record<string, string> = {
  open: 'Откроет свою группу',
  home: 'Даст дом для группы',
  join: 'Хочет в группу',
  member: 'Уже в группе',
  leader: 'Ведёт группу',
};
const MDG_NO_ANSWER = 'Не ответил';

const ORIGIN_LABELS: Record<string, string> = { 'бот': 'Бот', 'таблица': 'Таблица', 'ui': 'Дашборд' };

/** Окно «обратная связь свежая» для здоровья группы и сводки координаторов. */
const FRESH_FEEDBACK_DAYS = 30;

const REJECT_REASON_TEXT: Record<string, string> = {
  time: 'не подошло время',
  far: 'далеко',
  age: 'не подходит возраст или состав',
  declined: 'человек отказался',
  other: 'другое',
};

const CANCEL_TEXT: Record<string, string> = {
  campaign_ended: 'кампания завершена',
  declined: 'отказались', no_answer: 'не отвечают', duplicate: 'дубль заявки', self_found: 'нашли группу сами', other: 'другое',
};

const TYPE_LABEL: Record<OtherItem['type'], string> = {
  join_group: 'Хочет в домашнюю группу', lead_group: 'Хочет открыть группу или дать дом', question: 'Вопрос служителю',
  already_member: 'Уже состоит в группе', already_leader: 'Уже ведёт группу',
};
const OTHER_CLOSED_LIMIT = 200;
/** Сколько подходящих людей показать у обращения «хочу открыть группу»: всего — числом, по именам — первых. */
const PROSPECTS_SHOWN = 20;

const CALL_RESULT_TEXT: Record<string, string> = {
  reached: 'Звонок: дозвонились', no_answer: 'Звонок: не дозвонились', later: 'Звонок: просили перезвонить позже', refused: 'Звонок: отказался',
};

/** Строка ленты по записи журнала; null — запись для ленты не предназначена. Личных данных в журнале нет. */
function auditText(a: AuditRow): string | null {
  const after = a.after ?? {};
  switch (a.action) {
    case 'request.transfer_start':
      return `Начат повторный подбор · ${a.actor}`;
    case 'request.approve': {
      const ended = after['ended_groups'];
      const from = Array.isArray(ended) ? ' · Выход из ' + ended.map((id) => groupCode(Number(id))).join(', ') : '';
      return `Утверждено: ${String(after['final_group'] ?? '—')}${from} · ${a.actor}`;
    }
    case 'request.reject': {
      const id = Number(after['rejected_group_id']);
      const reason = REJECT_REASON_TEXT[String(after['reason'])] ?? String(after['reason'] ?? '');
      const note = nonBlank(a.note);
      return `Отклонена группа ${Number.isFinite(id) ? groupCode(id) : '—'}: ${reason}${note ? ` («${note}»)` : ''} · ${a.actor}`;
    }
    case 'request.need_call':
      return `Отмечено «нужен звонок» · ${a.actor}`;
    case 'request.group_created': {
      const id = Number(after['groupId']);
      return `По заявке заведена группа ${Number.isFinite(id) ? groupCode(id) : '—'} · ${a.actor}`;
    }
    case 'request.need_call_off':
      return `Отметка «нужен звонок» снята · ${a.actor}`;
    case 'request.params': {
      const parts: string[] = [];
      if (after['street'] === true) parts.push('улица');
      if (after['street'] === false) parts.push('правка улицы снята');
      if (after['schedule'] === true) parts.push('удобное время');
      if (after['schedule'] === false) parts.push('правка времени снята');
      return `Уточнено вручную: ${parts.join(', ') || 'параметры подбора'} · ${a.actor}`;
    }
    case 'request.edit': {
      const names: Record<string, string> = {
        fio: 'ФИО', phone: 'телефон', age: 'возраст', place: 'район', note: 'комментарий', address: 'улица и дом', schedule: 'удобное время',
        hobby: 'хобби', profession: 'профессия', family: 'семья', transport: 'транспорт', source: 'источник', ministry: 'служение', extra: 'дополнительно',
        recommended: 'рекомендованная группа', recommendedAt: 'дата рекомендации', finalGroup: 'ходит в группу', attendance: 'контроль посещения',
      };
      const fields = Array.isArray(after['fields']) ? (after['fields'] as unknown[]).map((f) => names[String(f)] ?? String(f)) : [];
      return `Исправлено вручную: ${fields.join(', ') || 'данные заявки'} · ${a.actor}`;
    }
    case 'request.assign': {
      const who = nonBlank(typeof after['responsible'] === 'string' ? after['responsible'] : null);
      return who ? `В работе у: ${who} · ${a.actor}` : `Снята ответственность за заявку · ${a.actor}`;
    }
    case 'request.call': {
      const text = CALL_RESULT_TEXT[String(after['result'])] ?? 'Звонок';
      const note = nonBlank(a.note);
      return `${text}${note ? ` («${note}»)` : ''} · ${a.actor}`;
    }
    case 'request.close': {
      const note = nonBlank(a.note);
      const what = after['outcome'] === 'cancel'
        ? `Аннулирована: ${CANCEL_TEXT[String(after['reason'])] ?? 'причина не указана'}`
        : 'Отмечена обработанной';
      return `${what}${note ? ` («${note}»)` : ''} · ${a.actor}`;
    }
    case 'request.from_closed_group':
      return `Подбор после закрытия группы ${String(after['code'])} · ${a.actor}`;
    case 'request.repeat':
      return `Повторное обращение (${String(after['source'] ?? 'анкета')})${after['reopened'] ? ' · возвращена в работу' : ''}`;
    case 'request.reopen':
      return `Возвращена в работу · ${a.actor}`;
    case 'request.data_changed': {
      const fields = Array.isArray(after['fields']) ? (after['fields'] as unknown[]).map(String).filter(Boolean) : [];
      return fields.length > 0 ? `Данные для подбора изменились: ${fields.join(', ').toLowerCase()}` : 'Данные для подбора изменились';
    }
    case 'request.strange':
      return after['value'] === true ? `Отмечено «странный человек» · ${a.actor}` : `Метка «странный человек» снята · ${a.actor}`;
    case 'request.reconcile': {
      // group_ids — все группы; у записей до «нескольких групп» только group_id.
      const raw = Array.isArray(after['group_ids']) ? after['group_ids'] : [after['group_id']];
      const ids = raw.map(Number).filter((n) => Number.isFinite(n));
      const codes = ids.length ? ids.map((n) => groupCode(n)).join(', ') : '—';
      const many = ids.length > 1;
      const already = after['already'] === true ? ' (уже было)' : '';
      return after['kind'] === 'leader'
        ? `Разобрано: ${many ? 'группы' : 'группа'} ${codes} ${many ? 'связаны' : 'связана'} с этим ведущим${already} · ${a.actor}`
        : `Разобрано: внесён в состав ${many ? 'групп' : 'группы'} ${codes}${already} · ${a.actor}`;
    }
    default:
      return null;
  }
}

/** Число участников с учётом утверждённых после обратной связи; неизвестное остаётся неизвестным, пока никого не утвердили. */
const effectivePeople = (people: number | null, placed: number): number | null =>
  placed > 0 ? (people ?? 0) + placed : people;

/** Откуда значение: правка координатора важнее ответа из анкеты. */
function paramInfo(manual: string | null | undefined, anketa: string | null | undefined): ParamInfo {
  const m = nonBlank(manual);
  if (m) return { text: m, source: 'manual' };
  const a = nonBlank(anketa);
  return a ? { text: a, source: 'anketa' } : { text: null, source: null };
}

/**
 * Заявка «как пришла»: то, что человек заполнил сам (в боте или в форме), без пометок служителей.
 * Нужна, чтобы координатор мог сверить, правильно ли система поняла карточку. Пустое не показываем.
 */
function originalFields(r: DashboardRequest): OriginalField[] {
  // Снимок самой заявки (миграция 057): текущие данные человека — в его записи, а здесь то, что пришло.
  const raw = r.raw;
  const rows: [string, string | null][] = [
    ['ФИО', nonBlank(raw.fio)],
    ['Телефон', displayPhone(raw.phones, raw.phone)],
    ['Возраст', nonBlank(raw.age)],
    ['Район и метро (как написал)', nonBlank(raw.place)],
    ['Церковь', nonBlank(r.church)],
    ['Ответ про малую группу', r.intake_intent === 'lead' ? 'Хочу стать ведущим' : r.mdg_status ? (MDG_LABELS[r.mdg_status] ?? null) : null],
    ['Кто ведущий', nonBlank(r.leader_name)],
    ['Удобные дни и время', nonBlank(raw.schedule)],
    ['Улица и дом', nonBlank(raw.address)],
    ['Вопрос или сообщение', nonBlank(r.text)],
  ];
  return rows.filter((row): row is [string, string] => row[1] !== null).map(([label, value]) => ({ label, value })).concat(r.survey_fields ?? []);
}

function tableFieldsOf(r: DashboardRequest): RequestTableFields {
  return {
    note: nonBlank(r.note), source: nonBlank(r.source), ministry: nonBlank(r.ministry), extra: nonBlank(r.extra),
    recommended: nonBlank(r.recommended), recommendedAt: validIsoDate(r.recommended_at), finalGroup: nonBlank(r.final_group),
    attendance: nonBlank(r.attendance),
  };
}

function sourceOfProposal(
  stored: { groupId: number | null; source: 'script' | 'agent' | 'manual' } | undefined, shownGroupId: number,
): 'script' | 'agent' {
  // «manual» — выбор координатора; в интерфейсе он такой же «не расчёт»: показываем как расчёт, а не как модель.
  return stored && stored.groupId === shownGroupId && stored.source === 'agent' ? 'agent' : 'script';
}

const NOTICE_TO = { person: 'человеку', leader: 'ведущему' } as const;
const NOTICE_WHO = { person: 'Человек', leader: 'Ведущий' } as const;
const NOTICE_ANSWER = {
  will_call: '«Позвоню в течение 24 часов»', no_time: '«Нет времени»', waiting: '«Жду звонка»', not_fit: '«Группа не подходит»',
} as const;

/** Строки журнала заявки по одному сообщению в MAX: дошло или нет и что нажали. Время — ISO, дату журнал берёт сам. */
function noticeLog(n: BotNotice & { groupId: number; createdAt?: string }): { at: string | null; text: string }[] {
  const to = `${NOTICE_TO[n.recipient]} (${groupCode(n.groupId)})`;
  const out: { at: string | null; text: string }[] = [];
  if (n.status === 'sent') out.push({ at: n.sentAt, text: `Сообщение в MAX ${to}: доставлено` });
  else if (n.status === 'failed') out.push({ at: n.createdAt ?? null, text: `Сообщение в MAX ${to}: не дошло` });
  else if (n.status === 'no_chat') out.push({ at: n.createdAt ?? null, text: `Сообщение в MAX ${to} не ушло: нет в боте MAX` });
  if (n.answer) out.push({ at: n.answeredAt, text: `${NOTICE_WHO[n.recipient]} нажал ${NOTICE_ANSWER[n.answer]} (MAX)` });
  return out;
}

const nonBlank = (s: string | null | undefined): string | null => {
  const t = s?.trim();
  return t ? t : null;
};


/** Телефон для показа: первый из списка номеров, иначе как записан; российский форматируем, остальное — как есть. */
function displayPhone(phones: readonly string[] | null | undefined, phone: string | null | undefined): string | null {
  return nonBlank(formatPhone(nonBlank(phones?.[0]) ?? nonBlank(phone)));
}

function sourceLabel(origin: string | null | undefined, source: string | null | undefined): string {
  const base = ORIGIN_LABELS[origin ?? ''] ?? 'Дашборд';
  const detail = nonBlank(source);
  // «Таблица» в колонке «источник» — то же самое, что происхождение; дубль в подписи ни к чему.
  if (!detail || [base, origin ?? ''].some((s) => s.toLowerCase() === detail.toLowerCase())) return base;
  return `${base} · ${detail}`;
}

function joinParts(parts: (string | null | undefined)[], sep: string): string | null {
  const present = parts.map(nonBlank).filter((p): p is string => p !== null);
  return present.length ? present.join(sep) : null;
}

/**
 * Чистая сборка всех представлений. Движок внедряется: в тестах подставляется поддельный,
 * в бою — настоящий (`composition.ts`).
 *
 * Группа со статусом «Закрыта»/«Недвижимость» входит и в справочник, и в движок: справочник
 * показывает всё, а отсеивать неподходящее для подбора — забота самого движка, а не этого слоя.
 */
export function buildViews(input: ViewsInput, engine: PlanEngineApi, now: Date, options: ViewsOptions = {}): Views {
  return buildViewsWithPlan(input, engine, now, options).views;
}

/** Представления и сам план: автоматический подбор берёт из плана то, что нужно сохранить. */
export function buildViewsWithPlan(
  input: ViewsInput, engine: PlanEngineApi, now: Date, options: ViewsOptions = {},
): {
  views: Views; plan: PlanOutput; openRequestIds: number[]; signatures: Map<number, string>; snapshots: Map<number, InputSnapshot>;
  assistantCandidates: AssistantCandidate[];
  /** Группы, которые сейчас принимают людей: по ним запуск подбора отличает «группа закрылась» от прочих замен. */
  openGroupIds: Set<number>;
} {
  const defaultCapacity = options.defaultCapacity ?? DEFAULT_CAPACITY;
  const timeZone = options.timeZone ?? DEFAULT_TIME_ZONE;
  const today = localIsoDate(now, timeZone);
  const generatedAt = now.toISOString();
  const settings = { ...engine.DEFAULT_SETTINGS, defaultCapacity };

  // Сколько человек в группе, считая ручной состав и утверждённых сервисом: число из таблицы бывает пустым или отстаёт.
  const memberCounts = new Map<number, number>();
  const bump = (groupId: number) => memberCounts.set(groupId, (memberCounts.get(groupId) ?? 0) + 1);
  const byPerson = new Map<string, NonNullable<RequestItem['participations']>>();
  const groupIndex = new Map(input.groups.map((g) => [g.id, g]));
  for (const m of input.participations?.active ?? []) {
    const g = groupIndex.get(m.group_id);
    if (!g) continue;
    bump(g.id);
    const list = byPerson.get(m.personKey) ?? [];
    list.push({
      groupId: g.id, code: groupCode(g.id), leader: g.leader, membershipKey: m.membershipKey,
      since: m.joined_on ?? m.placedOn,
    });
    byPerson.set(m.personKey, list);
  }
  if (!input.participations) {
    for (const m of input.members ?? []) bump(m.group_id);
    for (const r of input.requests) if (r.type === 'join_group' && r.status === DONE && r.group_id !== null) bump(r.group_id);
  }
  const headcount = (g: { id: number; people: number | null }): number =>
    Math.max(effectivePeople(g.people, input.placedNew?.get(g.id) ?? 0) ?? 0, memberCounts.get(g.id) ?? 0);
  // Росток — признак новизны действующей группы: только «Функционирует» и только первые четыре месяца после открытия, сколько бы
  // людей ни было (дата — `opened_on`, её ставит база при переводе в «Функционирует»). «На паузе», «Потенциальная» и
  // прочие ростка не получают. У старых групп даты открытия нет — они не новые.
  const isNewGroup = (g: { status: string; opened_on: string | null }): boolean =>
    g.status === 'Функционирует' && !!g.opened_on && (addMonthsIso(g.opened_on, NEW_GROUP_MONTHS) ?? '') > today;
  // Оранжевый росток (поле `empty`) — тоже только у «Функционирует», когда срок новой группы вышел, а людей мало. Если набралось
  // хотя бы три человека, отметка просто снимается; не набралось (у группы с датой открытия) — росток оранжевый. Совсем без людей
  // он оранжевый и у старых групп без даты. У новой группы его нет.
  const isWiltedGroup = (g: { id: number; status: string; opened_on: string | null; people: number | null }): boolean => {
    if (g.status !== 'Функционирует' || isNewGroup(g)) return false;
    const n = headcount(g);
    return n === 0 || (!!g.opened_on && n < NEW_GROUP_MIN_PEOPLE);
  };
  const coordsOf = (address: string | null | undefined) => input.geo?.get(addressKey(address) ?? '') ?? null;
  // Есть запись с точкой — «found», запись «не нашли» — «missing», записи нет (не спрашивали или геокодер выключен) — null.
  const geoStateOf = (address: string | null | undefined): 'found' | 'missing' | null => {
    const key = addressKey(address);
    if (key === null || !input.geo?.has(key)) return null;
    return input.geo.get(key) ? 'found' : 'missing';
  };

  // ── группы ────────────────────────────────────────────────────────────────
  const planGroups: PlanGroup[] = input.groups.map((g) => {
    const when = engine.parseGroupWhen(g.day, g.time);
    return {
      id: g.id,
      no: g.no,
      leader: g.leader,
      district: g.district,
      metro: nonBlank(g.metro),
      ageRanges: engine.parseGroupAgeRanges(g.age),
      days: when.days,
      slot: when.slot,
      // В подбор идёт только название улицы без дома: «Рылеева 30» и «ул. Рылеева, 32» — одна улица. Пустой адрес —
      // подбор откатывается на метро или ориентир (`metro`).
      street: streetName(g.address),
      coords: coordsOf(g.address),
      // Утверждённых сервисом после обратной связи ведущий в число ещё не внёс — добавляем сами.
      people: input.participations && memberCounts.has(g.id) ? headcount(g) : effectivePeople(g.people, input.placedNew?.get(g.id) ?? 0),
      // Своя вместимость группы; не задана — общая (HG_DEFAULT_CAPACITY).
      capacity: g.capacity ?? defaultCapacity,
      status: g.status,
      // Пусто = принимает: «НЕТ» ставят явно, когда группа полна или не хочет новых.
      acceptsNew: g.open_to_new?.trim().toUpperCase() !== 'НЕТ',
      doNotRefer: g.do_not_refer,
      chamber: g.chamber,
      gender: groupGender(g.composition),
      verifiedDaysAgo: daysSince(validIsoDate(g.feedback_at), today),
      isNew: isNewGroup(g),
    };
  });
  const planGroupById = new Map(planGroups.map((g) => [g.id, g]));
  const sourceGroupById = new Map(input.groups.map((g) => [g.id, g]));

  const brief = (id: number): GroupBrief | null => {
    const p = planGroupById.get(id);
    const g = sourceGroupById.get(id);
    if (!p || !g) return null;
    return {
      id: p.id,
      no: p.no,
      code: groupCode(p.id),
      leader: p.leader,
      district: p.district,
      metro: p.metro,
      whenText: engine.formatWhen(p.days, p.slot, g.time),
      people: p.people,
      capacity: p.capacity,
      free: Math.max(0, p.capacity - (p.people ?? 0)),
      direction: g.direction,
      isNew: isNewGroup(g),
      empty: isWiltedGroup(g),
    };
  };

  const metroIndex = engine.buildMetroIndex(input.groups);

  // ── заявки ────────────────────────────────────────────────────────────────
  const joinRequests = input.requests.filter((r) => r.type === 'join_group');

  // ── пол ───────────────────────────────────────────────────────────────────
  // Поставленный вручную или моделью (по ключу человека) важнее вывода из ФИО: ФИО бывает неоднозначным.
  const genders = input.genders ?? new Map<string, GenderRow>();
  const genderOf = (key: string, fio: string | null | undefined): GenderInfo => {
    const own = genders.get(key);
    if (own) return { value: own.gender, by: own.by === GENDER_BY_AI ? 'ai' : 'manual' };
    const guessed = genderFromFio(fio);
    return { value: guessed, by: guessed ? 'fio' : null };
  };
  /**
   * Человек заявки в «Людях»: регистрация или карточка (миграция 057). «r…» — только у старой удалённой заявки без
   * человека: такие в выдачу не попадают, ключ на всякий случай остаётся однозначным.
   */
  const requestKey = (r: Pick<DashboardRequest, 'id' | 'user_id' | 'person_id'>): string =>
    r.user_id !== null ? `u${r.user_id}` : r.person_id != null ? `p${r.person_id}` : `r${r.id}`;

  /** Удобное время человека: подходящие дни и время суток и то, что он назвал неподходящим («кроме воскресенья»). */
  const humanWhen = (text: string | null): HumanWhen => {
    const w = engine.parseHumanSchedule(text);
    return { days: w.days, slot: w.slot, avoidDays: w.avoidDays, avoidSlots: w.avoidSlots };
  };

  /** Удобное время и улица: правка координатора важнее ответа из анкеты. */
  const scheduleOf = (r: DashboardRequest): ParamInfo => paramInfo(r.manual_schedule, r.schedule);
  const streetOf = (r: DashboardRequest): ParamInfo => paramInfo(r.manual_street, r.address);

  /** Записи человека, которые читает помощник (после очистки от контактов), и разбор скриптом. */
  const briefOf = (r: DashboardRequest): RawBrief => ({ place: nonBlank(r.place), age: nonBlank(r.age), schedule: scheduleOf(r).text });
  /** Разбор помощника применяется, только пока запись та же, по которой он сделан. */
  const hintOf = (r: DashboardRequest): StoredHint | null => {
    const h = input.hints?.get(r.id);
    return h && h.baseHash === baseHash(briefOf(r)) ? h : null;
  };

  /** Что подставил помощник вместо непонятого скриптом — для пометки «проверьте» и для расчёта. */
  const resolveWithHint = (r: DashboardRequest) => {
    const b = briefOf(r);
    const hint = hintOf(r);
    const scriptDistrict = engine.resolveDistrict(b.place, metroIndex);
    const scriptAge = engine.parseAgeRange(r.age);
    const scriptWhen = humanWhen(b.schedule);
    // «Кроме воскресенья» — тоже понятый ответ: помощника из-за него звать не нужно.
    const whenKnown = scriptWhen.days.length > 0 || scriptWhen.slot !== null || scriptWhen.avoidDays.length > 0 || scriptWhen.avoidSlots.length > 0;
    const filled: ('район' | 'возраст' | 'время')[] = [];
    let district = scriptDistrict;
    let ageRange = scriptAge;
    let when = scriptWhen;
    if (hint) {
      if (district === null && hint.district) { district = hint.district; filled.push('район'); }
      const hintAge = hint.age ? engine.parseAgeRange(hint.age) : null;
      if (ageRange === null && hintAge) { ageRange = hintAge; filled.push('возраст'); }
      if (!whenKnown && (hint.days.length > 0 || hint.slot)) {
        when = { days: hint.days as Day[], slot: (hint.slot as Slot | null) ?? null, avoidDays: [], avoidSlots: [] };
        filled.push('время');
      }
    }
    return {
      district, ageRange, when, filled, hint,
      needs: needsOf(b, { district: scriptDistrict, ageKnown: scriptAge !== null, whenKnown }),
      // Что понял скрипт сам (без подстановок помощника) — это и уходит помощнику как уже известное.
      script: { district: scriptDistrict, ageKnown: scriptAge !== null, when: scriptWhen },
    };
  };

  const planRequestOf = (r: DashboardRequest): PlanRequest => {
    const resolved = resolveWithHint(r);
    return {
      id: r.id,
      fio: nonBlank(r.fio) ?? 'Без имени',
      gender: genderOf(requestKey(r), r.fio).value,
      ageRange: resolved.ageRange,
      district: resolved.district,
      place: nonBlank(r.place),
      // Удобные дни и время — свободный текст человека или правка координатора; разбираем его честно:
      // что неясно, остаётся пустым (или берётся из разбора помощника, если он есть).
      days: resolved.when.days,
      slot: resolved.when.slot,
      street: streetOf(r).text,
      coords: coordsOf(streetOf(r).text),
      transport: r.transport ?? null,
      rejectedGroupIds: [...(input.rejectedGroups?.get(r.id) ?? [])],
      avoidDays: resolved.when.avoidDays,
      avoidSlots: resolved.when.avoidSlots,
      pinnedGroupId: null,
      waitingDays: daysSince(validIsoDate(r.date), today),
    };
  };

  // ── группа, заведённая по заявке ─────────────────────────────────────────
  // Связь — `source_request_id` (миграция 032): потенциальная группа из «хочу открыть» или «Создать группу по заявке».
  const groupBySourceRequest = new Map<number, DashboardGroup>();
  for (const g of input.groups) if (g.source_request_id != null) groupBySourceRequest.set(g.source_request_id, g);
  const ownGroupOf = (r: DashboardRequest): OwnGroup | null => {
    const g = groupBySourceRequest.get(r.id);
    return g ? { id: g.id, code: groupCode(g.id), status: g.status } : null;
  };
  const DISTRICT_SET: ReadonlySet<string> = new Set(ALL_DISTRICTS);
  const AGE_SET: ReadonlySet<string> = new Set(AGE_GROUPS);
  /**
   * Поля формы «Новая группа» по заявке: ведущий — сам человек, район и улица — как их понял подбор, день — если человек
   * назвал ровно один. Группа новая, поэтому «Потенциальная»: в подбор она пойдёт, когда её переведут в «Функционирует».
   * Всё, что в поля не легло (место словами, удобное время), уходит в комментарий: служитель допишет руками.
   */
  const groupDraftOf = (r: DashboardRequest): GroupDraftView => {
    const lead = planRequestOf(r);
    const place = nonBlank(r.place);
    const schedule = scheduleOf(r).text;
    const age = nonBlank(r.age);
    const phone = nonBlank(r.phone) ?? nonBlank(r.phones?.[0]);
    const fields: Record<string, string> = {
      leader: nonBlank(r.fio) ?? '',
      status: 'Потенциальная',
      comment: [
        `Заведена по заявке №${r.id} («${TYPE_LABEL[r.type as OtherItem['type']] ?? 'обращение'}»)`,
        place ? `Место: ${place}` : null,
        schedule ? `Удобное время: ${schedule}` : null,
      ].filter(Boolean).join('. ') + '.',
      ...(phone ? { phone } : {}),
      ...(lead.district && DISTRICT_SET.has(lead.district) ? { district: lead.district } : {}),
      ...(age && AGE_SET.has(age) && lead.ageRange ? { age: lead.ageRange[1] === 120 ? `${lead.ageRange[0]}+` : `${lead.ageRange[0]}-${lead.ageRange[1]}` } : {}),
      ...(lead.street ? { address: lead.street } : {}),
      ...(lead.days.length === 1 ? { day: lead.days[0]! } : {}),
    };
    return { requestId: r.id, fio: nonBlank(r.fio) ?? 'Без имени', fields, ownGroup: ownGroupOf(r) };
  };

  // ── метка «Странный человек» ──────────────────────────────────────────────
  // Метка лежит на человеке (u12, p7), а у заявки человек — ссылкой (миграция 057). Угадывания по телефону больше нет:
  // одного человека с двумя записями склеила миграция, а метка не должна переходить на чужого с тем же номером.
  const strangeMarks = input.strange ?? new Map<string, StrangeMarkRow>();
  /** Последние десять цифр номера: по ним ответ ведущего боту находит его группу (ниже). */
  const phoneIdent = (phone: string | null | undefined): string | null => {
    const digits = (phone ?? '').replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-10) : null;
  };
  const toStrange = (row: StrangeMarkRow): StrangeMark => ({ by: row.by, at: new Date(row.at).toISOString(), note: row.note });
  const strangeOf = (key: string): StrangeMark | null => {
    const own = strangeMarks.get(key);
    return own ? toStrange(own) : null;
  };
  const strangeOfRequest = (r: DashboardRequest): StrangeMark | null => strangeOf(requestKey(r));

  const joinById = new Map(joinRequests.map((r) => [r.id, r]));
  // Отпечаток данных заявки и закрепление: предложение, полученное по другим данным, устарело —
  // его группа не закрепляется, заявку пересчитает следующий «Закрепить подбор» или «Подобрать заново».
  const signatures = new Map<number, string>();
  const snapshots = new Map<number, InputSnapshot>();
  const dataChanged = new Set<number>();
  const planRequests = new Map<number, PlanRequest>();
  for (const r of joinRequests) {
    const base = planRequestOf(r);
    const signature = inputSignature(base);
    signatures.set(r.id, signature);
    snapshots.set(r.id, inputSnapshot(base));
    const stored = input.activeProposals?.get(r.id);
    const changed = stored !== undefined && stored.groupId !== null && stored.inputHash != null && stored.inputHash !== signature;
    if (changed) dataChanged.add(r.id);
    // Вернуть можно только вместо закреплённого автоматом: поставленное человеком сильнее. И только при тех же данных заявки.
    const restoreGroupIds = changed || (stored !== undefined && stored.source !== 'script')
      ? []
      : (input.restorable?.get(r.id) ?? []).filter((x) => x.inputHash === signature).map((x) => x.groupId);
    planRequests.set(r.id, { ...base, pinnedGroupId: changed ? null : (stored?.groupId ?? null), restoreGroupIds });
  }
  const openRequests = joinRequests.filter((r) => r.status !== DONE && r.status !== CANCELLED);
  // Отмеченные «странными» в подбор обычных групп не идут и мест не занимают: для них нужна отдельная группа, и решает человек.
  const strangeIds = new Set(openRequests.filter((r) => strangeOfRequest(r) !== null).map((r) => r.id));
  const openPlanRequests = openRequests.filter((r) => !strangeIds.has(r.id)).map((r) => planRequests.get(r.id)!);

  const plan: PlanOutput = engine.buildPlan({ requests: openPlanRequests, groups: planGroups, settings });
  for (const id of strangeIds) {
    plan.entries.set(id, { kind: 'none', code: 'strange', reason: 'Отмечен как «странный человек»: нужна отдельная группа, подберите её вручную' });
  }

  const bucketById = new Map<number, Bucket>();
  for (const r of joinRequests) {
    bucketById.set(r.id, engine.bucketOf({
      status: r.status, entry: plan.entries.get(r.id), callback: r.callback, settings,
    }));
  }

  const counters: Counters = { ready: 0, callback: 0, human: 0, done: 0, cancelled: 0 };
  for (const b of bucketById.values()) counters[b] += 1;

  const summary = engine.buildTodaySummary({
    requests: openPlanRequests, entries: plan.entries, groups: planGroups, settings,
  });

  const candidate = (s: ScoredGroup, confidence: number | null): Candidate | null => {
    const group = brief(s.groupId);
    return group ? { group, score: s.score, confidence, reasons: s.reasons } : null;
  };

  // Что изменилось у заявки с тех пор, как предложили группу: разница между снимком у предложения и текущими данными.
  const changesOf = (requestId: number): DataChange[] | null => {
    if (!dataChanged.has(requestId)) return null;
    const before = input.activeProposals?.get(requestId)?.inputSnapshot;
    const now = snapshots.get(requestId);
    return before && now ? diffSnapshots(before, now) : null;
  };

  const proposalOf = (e: PlanEntryProposal, requestId: number): Proposal | null => {
    const main = candidate(e.main, e.confidence);
    if (!main) return null;
    const displacedGroup = e.displaced ? brief(e.displaced.groupId) : null;
    return {
      // Закреплено, если в «предварительно» уже лежит предложение именно на эту группу.
      saved: input.activeProposals?.get(requestId)?.groupId === main.group.id && !dataChanged.has(requestId),
      dataChanged: dataChanged.has(requestId),
      changes: changesOf(requestId),
      // Источник — тот, кто предложил эту группу и сохранил предложение; иначе это свежий расчёт.
      source: sourceOfProposal(input.activeProposals?.get(requestId), main.group.id),
      main,
      knownParams: e.knownParams,
      alternatives: e.alternatives.map((a) => candidate(a, a.confidence ?? null)).filter((c): c is Candidate => c !== null),
      displaced: e.displaced && displacedGroup ? { group: displacedGroup, takenBy: e.displaced.takenBy } : null,
    };
  };

  const splitEntry = (entry: PlanEntry | undefined, requestId: number): { proposal: Proposal | null; noPlan: NoPlan | null } => {
    if (!entry) return { proposal: null, noPlan: null };
    if (entry.kind === 'none') return { proposal: null, noPlan: { code: entry.code, reason: entry.reason } };
    const proposal = proposalOf(entry, requestId);
    // Движок назвал группу, которой нет в справочнике, — не показываем полуплан.
    return proposal
      ? { proposal, noPlan: null }
      : { proposal: null, noPlan: { code: 'nogroup', reason: 'Предложенная группа не найдена в справочнике' } };
  };

  const auditByRequest = new Map<number, AuditRow[]>();
  for (const a of input.audit ?? []) auditByRequest.set(a.entity_id, [...(auditByRequest.get(a.entity_id) ?? []), a]);

  // Номер обращения определяем до фильтрации, включая аннулированные заявки.
  const appealNumbers = new Map<number, number>();
  const countsByPerson = new Map<string, number>();
  for (const request of [...joinRequests].sort((a, b) => a.id - b.id)) {
    const key = requestKey(request);
    const repeats = auditByRequest.get(request.id)?.filter((a) => a.action === 'request.repeat').length ?? 0;
    const count = (countsByPerson.get(key) ?? 0) + 1 + repeats;
    countsByPerson.set(key, count);
    if (count > 1) appealNumbers.set(request.id, count);
  }

  const logOf = (r: DashboardRequest, finalBrief: GroupBrief | null): LogEntry[] => {
    const log: LogEntry[] = [{ at: validIsoDate(r.date), text: `Заявка создана (${sourceLabel(r.origin, r.source)})` }];
    const recommended = nonBlank(r.recommended);
    if (recommended) log.push({ at: validIsoDate(r.recommended_at), text: `Рекомендована группа: ${recommended}` });
    const trail = auditByRequest.get(r.id) ?? [];
    const approved = nonBlank(r.final_group)
      ?? (r.status === DONE && finalBrief ? `${finalBrief.code}, ${finalBrief.leader}` : null);
    // Если утверждение есть в журнале, строка о нём придёт оттуда — с автором и датой.
    if (approved && !trail.some((a) => a.action === 'request.approve')) log.push({ at: null, text: `Утверждена: ${approved}` });
    // Записи аудита и сообщения в MAX приходят из разных источников; в журнал они должны лечь по времени события, а не
    // «сначала всё из аудита, потом всё из MAX» — иначе дни в карточке перемешаны. Дата в журнале дневная, поэтому
    // порядок держим по полному моменту, пока он есть. Запись без момента остаётся за предыдущей.
    const timed: { ts: number | null; entry: LogEntry }[] = [];
    for (const a of trail) {
      const text = auditText(a);
      if (text) timed.push({ ts: a.at ? new Date(a.at).getTime() : null, entry: { at: a.at ? localIsoDate(a.at, timeZone) : null, text } });
    }
    // Сообщения в MAX — в журнал все, по всем утверждениям: блок в карточке показывает только последнее, а история нужна.
    for (const n of noticesByRequest.get(r.id) ?? []) {
      for (const e of noticeLog(n)) {
        const ts = e.at ? new Date(e.at).getTime() : null;
        timed.push({ ts: ts !== null && Number.isFinite(ts) ? ts : null, entry: { at: e.at ? localIsoDate(new Date(e.at), timeZone) : null, text: e.text } });
      }
    }
    let prev = -Infinity;
    const keyed = timed.map((t, i) => {
      if (t.ts !== null) prev = t.ts;
      return { key: prev, i, entry: t.entry };
    });
    keyed.sort((x, y) => x.key - y.key || x.i - y.i);
    for (const k of keyed) log.push(k.entry);
    const cancelReason = nonBlank(r.cancel_reason);
    if (cancelReason) log.push({ at: null, text: `Причина аннулирования: ${cancelReason}` });
    const attendance = nonBlank(r.attendance);
    if (attendance) log.push({ at: null, text: `Контроль посещения: ${attendance}` });
    return log;
  };

  /** Разбор помощника для карточки: что он определил (проверьте) и что советует спросить. */
  const assistantNote = (r: DashboardRequest): AssistantNote | null => {
    const { hint, filled } = resolveWithHint(r);
    if (!hint || (filled.length === 0 && hint.questions.length === 0 && !hint.note)) return null;
    return { filled, questions: [...hint.questions], note: hint.note ?? null };
  };

  // Что помощник может разобрать сейчас: открытые заявки, где в записи есть текст, а скрипт его не понял, и разбора ещё нет.
  const assistantCandidates: AssistantCandidate[] = [];
  // Окно «ИИ-разбор»: разобранные, где чего-то не хватает (ждут служителя), и ещё не разобранные.
  const reviewed: AssistantReviewItem[] = [];
  const unreviewed: AssistantReviewItem[] = [];
  for (const r of openRequests) {
    const resolved = resolveWithHint(r);
    if (!anyNeed(resolved.needs)) continue;
    const b = briefOf(r);
    const missing = (['район', 'возраст', 'время'] as const).filter((f, i) =>
      [resolved.needs.district, resolved.needs.age, resolved.needs.time][i] && !resolved.filled.includes(f));
    const item = (state: AssistantReviewItem['state']): AssistantReviewItem => ({
      requestId: r.id, fio: nonBlank(r.fio) ?? 'Без имени', state, missing, filled: resolved.filled,
      questions: [...(resolved.hint?.questions ?? [])], note: resolved.hint?.note ?? null,
      place: b.place, age: b.age, schedule: b.schedule,
    });
    // Помощнику уходит и то, что скрипт уже понял (район, дни, время суток), чтобы он не разбирал это заново.
    if (!resolved.hint) {
      assistantCandidates.push({ id: r.id, brief: b, needs: resolved.needs, script: scriptFactsOf(resolved.script) });
      unreviewed.push(item('new'));
    } else if (missing.length > 0) {
      reviewed.push(item('reviewed'));
    }
  }

  // Выбор координатора («Выбрать») — главным предложением, даже если расчёт его не назвал: группа могла не пройти отсев
  // расчёта (другой район, нет мест), а решение за человеком. Прежняя главная уходит в запасные.
  const withChosen = (requestId: number, computed: Proposal | null, knownParams: number): Proposal | null => {
    const stored = input.activeProposals?.get(requestId);
    if (!stored || stored.source !== 'manual' || stored.groupId === null) return computed;
    const chosenId = stored.groupId;
    if (computed?.main.group.id === chosenId) return { ...computed, chosen: true };
    const group = brief(chosenId);
    if (!group) return computed;
    const main: Candidate = computed?.alternatives.find((c) => c.group.id === chosenId) ?? { group, score: 0, confidence: null, reasons: [] };
    const rest = computed ? [computed.main, ...computed.alternatives].filter((c) => c.group.id !== chosenId) : [];
    return {
      changes: null, dataChanged: false, saved: true, source: 'script', main, knownParams: computed?.knownParams ?? knownParams,
      alternatives: rest.slice(0, 2), displaced: null, chosen: true,
    };
  };
  const noticesByRequest = new Map<number, (BotNotice & { groupId: number; createdAt?: string })[]>();
  for (const n of input.notices ?? []) noticesByRequest.set(n.requestId, [...(noticesByRequest.get(n.requestId) ?? []), n]);
  // По последнему утверждению: группа самого свежего сообщения и по одному сообщению на сторону — последнее. Не «группа
  // заявки»: заявка, которую человек вернул кнопкой «Группа не подходит», уже без группы, а координатору как раз нужно
  // видеть, что он нажал. Переутвердили в другую группу — свежее сообщение уже про неё, старые уходят в журнал.
  const botNoticesOfId = (requestId: number): BotNotice[] | undefined => {
    const all = noticesByRequest.get(requestId) ?? [];
    const latest = all.at(-1);
    if (!latest) return undefined;
    const last = new Map(all.filter((n) => n.groupId === latest.groupId).map((n) => [n.recipient, n]));
    return (['person', 'leader'] as const).flatMap((k) => {
      const n = last.get(k);
      return n ? [{
        recipient: n.recipient, groupCode: groupCode(n.groupId), status: n.status, error: n.error, answer: n.answer,
        sentAt: n.sentAt, answeredAt: n.answeredAt,
      }] : [];
    });
  };
  const botNoticesOf = (r: DashboardRequest): BotNotice[] | undefined => botNoticesOfId(r.id);

  const requestItems: RequestItem[] = [];
  for (const r of joinRequests) {
    const bucket = bucketById.get(r.id)!;
    if (bucket === 'cancelled') continue;
    const pr = planRequests.get(r.id)!;
    const split = splitEntry(plan.entries.get(r.id), r.id);
    const known = [pr.district !== null, pr.ageRange !== null, pr.days.length > 0 || pr.slot !== null, pr.street !== null].filter(Boolean).length;
    const proposal = bucket === 'done' ? split.proposal : withChosen(r.id, split.proposal, known);
    // Выбранная группа — уже план: «плана нет» рядом с ней только путает.
    const noPlan = proposal?.chosen ? null : split.noPlan;
    const botNotices = botNoticesOf(r);
    const finalBrief = bucket === 'done' && r.group_id !== null ? brief(r.group_id) : null;
    requestItems.push({
      id: r.id,
      ...(r.cancel_preview ? { cancelPreview: r.cancel_preview } : {}),
      appealNumber: appealNumbers.get(r.id),
      ...(r.event_program_deleted ? { eventProgramDeleted: true } : {}),
      ...(r.replaced_by_request_id ? { replacedByRequestId: r.replaced_by_request_id } : {}),
      // Родственники человека заявки — из «Людей» ниже (миграция 071), когда собраны все люди.
      relatives: [],
      personKey: requestKey(r),
      ...(byPerson.has(requestKey(r)) ? { participations: byPerson.get(requestKey(r))! } : {}),
      strange: strangeOfRequest(r),
      gender: genderOf(requestKey(r), r.fio),
      contactsHidden: false,
      fio: pr.fio,
      phone: displayPhone(r.phones, r.phone),
      ageLabel: nonBlank(r.age),
      place: pr.place,
      district: pr.district,
      days: pr.days,
      slot: pr.slot,
      scheduleInfo: scheduleOf(r),
      streetInfo: streetOf(r),
      streetGeo: geoStateOf(streetOf(r).text),
      hobby: nonBlank(r.hobby), profession: nonBlank(r.profession), family: nonBlank(r.family), familyKind: r.family_kind ?? null, transport: r.transport ?? null,
      original: originalFields(r), ...(r.profile_review ? { profileReview: true } : {}),
      street: pr.street,
      source: sourceLabel(r.origin, r.source),
      status: r.status,
      bucket,
      callback: r.callback,
      waitingDays: pr.waitingDays,
      dataFill: [pr.district !== null, pr.ageRange !== null, pr.days.length > 0 || pr.slot !== null, pr.street !== null],
      proposal,
      noPlan,
      assistant: assistantNote(r),
      finalGroup: finalBrief,
      ownGroup: ownGroupOf(r),
      finalGroupText: bucket === 'done' && !finalBrief ? nonBlank(r.final_group) : null,
      responsible: nonBlank(r.responsible), responsibleId: r.responsible_id,
      note: joinParts([r.note, r.extra], ' | '),
      table: tableFieldsOf(r),
      log: logOf(r, finalBrief),
      ...(botNotices ? { botNotices } : {}),
    });
  }
  // ── «Хотят открыть группу»: кого можно направить в будущую группу ───────────
  // Координатор при звонке говорит «могли бы направить к вам N человек»: считаем всех открытых «хочу в группу», кому
  // будущая группа подходит, даже если подбор уже предложил им другую (её код — рядом). Будущая группа — потенциальная,
  // заведённая по обращению (`source_request_id`, миграция 032), а без неё — ответы самого обращения.
  /** Будущая группа обращения: заведённая по нему потенциальная, а без неё — его ответы; null — место неизвестно. */
  const futureOf = (r: DashboardRequest): PlanGroup | null => {
    const linked = groupBySourceRequest.get(r.id);
    const own = linked ? planGroupById.get(linked.id) ?? null : null;
    if (own) return own;
    const lead = planRequestOf(r);
    if (lead.district === null && !lead.coords) return null;
    return {
      id: -r.id, no: null, leader: nonBlank(r.fio) ?? '', district: lead.district ?? 'Не указан', metro: null,
      ageRanges: lead.ageRange ? [lead.ageRange] : [], days: lead.days, slot: lead.slot, street: lead.street, coords: lead.coords ?? null,
      people: 0, capacity: defaultCapacity, status: 'Потенциальная', acceptsNew: true, doNotRefer: false, verifiedDaysAgo: null,
    };
  };
  const prospectsOf = (r: DashboardRequest): Prospects => {
    const linked = groupBySourceRequest.get(r.id);
    const future = futureOf(r);
    if (!future) return { futureGroup: null, unknownPlace: true, total: 0, items: [] };
    const scored = openPlanRequests
      .map((pr) => ({ pr, s: engine.scoreProspect(pr, future, settings) }))
      .filter((x): x is { pr: PlanRequest; s: NonNullable<typeof x.s> } => x.s !== null)
      .sort((a, b) => b.s.score - a.s.score || (b.pr.waitingDays ?? -1) - (a.pr.waitingDays ?? -1) || a.pr.id - b.pr.id);
    const items = scored.slice(0, PROSPECTS_SHOWN).map(({ pr, s }): ProspectItem => {
      const entry = plan.entries.get(pr.id);
      const src = joinById.get(pr.id);
      return {
        requestId: pr.id, fio: pr.fio, ageLabel: nonBlank(src?.age), place: nonBlank(src?.place), score: s.score, reasons: s.reasons,
        proposed: entry?.kind === 'proposal' ? groupCode(entry.main.groupId) : null,
      };
    });
    return { futureGroup: linked ? { id: linked.id, code: groupCode(linked.id) } : null, unknownPlace: false, total: scored.length, items };
  };

  // ── «Дают дом» ↔ «Хотят открыть группу»: кого с кем соединить ──────────────
  // Дом ищет ведущего, ведущий — дом. Оценка та же, что в подборе: ведущий — как заявка, дом — как будущая группа
  // (`futureOf`), поэтому совпадение района, возраста и времени считается одинаково в обе стороны. Без ответа анкеты
  // (заявки из таблицы) человек «хочет открыть группу», то есть готов вести: он в стороне ведущих.
  const openLeads = input.requests.filter((r) => r.type === 'lead_group' && r.status !== DONE && r.status !== CANCELLED);
  const homeRequests = openLeads.filter((r) => r.mdg_status === 'home');
  const leaderRequests = openLeads.filter((r) => r.mdg_status !== 'home' && r.intake_intent !== 'open');
  const samePerson = (a: DashboardRequest, b: DashboardRequest): boolean =>
    (a.user_id !== null && a.user_id === b.user_id) || (a.person_id != null && a.person_id === b.person_id);
  const pairsOf = (r: DashboardRequest): Pairs => {
    if (r.intake_intent === 'open') return { side: 'homes', total: 0, items: [] };
    const isHome = r.mdg_status === 'home';
    const scored = (isHome ? leaderRequests : homeRequests)
      .filter((x) => x.id !== r.id && !samePerson(x, r))
      .map((x) => {
        const home = isHome ? r : x;
        const future = futureOf(home);
        return { x, s: future ? engine.scoreProspect(planRequestOf(isHome ? x : r), future, settings) : null };
      })
      .filter((p): p is { x: DashboardRequest; s: NonNullable<typeof p.s> } => p.s !== null)
      .sort((a, b) => b.s.score - a.s.score || a.x.id - b.x.id);
    const items = scored.slice(0, PROSPECTS_SHOWN).map(({ x, s }): PairItem => ({
      requestId: x.id, fio: nonBlank(x.fio) ?? 'Без имени', ageLabel: nonBlank(x.age), place: nonBlank(x.place),
      score: s.score, reasons: s.reasons, ownGroup: ownGroupOf(x),
    }));
    return { side: isHome ? 'leaders' : 'homes', total: scored.length, items };
  };

  // Остальные обращения: всё, что не идёт в подбор, и аннулированные «хочу в группу» (чтобы вернуть в работу).
  const otherAll = input.requests.filter((r) => r.type !== 'join_group' || bucketById.get(r.id) === 'cancelled');
  const nonJoin = input.requests.filter((r) => r.type !== 'join_group');
  const otherState = (r: DashboardRequest): OtherItem['state'] => (r.status === DONE ? 'done' : r.status === CANCELLED ? 'cancelled' : 'open');
  /**
   * Чем закончилось закрытое обращение. Берём последнюю закрывающую запись журнала: разбор по справочникам
   * («Разобрать все готовые» закрывает пачкой и ответственного не ставит — отсюда «обработано» без «в работе у»)
   * или «Закрыть». Записи нет — обращение закрыли в таблице церкви или до журнала: говорим, что знаем.
   */
  const outcomeOf = (r: DashboardRequest): OtherItem['outcome'] => {
    if (otherState(r) === 'open') return null;
    const closing = (auditByRequest.get(r.id) ?? []).filter((a) => a.action === 'request.reconcile' || a.action === 'request.close').at(-1);
    const at = closing ? localIsoDate(closing.at, timeZone) : null;
    if (closing?.action === 'request.reconcile') {
      const after = closing.after ?? {};
      const raw = Array.isArray(after['group_ids']) ? after['group_ids'] : [after['group_id']];
      const groups = raw.map(Number).filter((n) => Number.isFinite(n)).map((id) => ({ id, code: groupCode(id) }));
      const text = after['kind'] === 'leader' ? 'Разобрано: связан с группой как ведущий' : 'Разобрано: внесён в состав группы';
      return { text, by: closing.actor, at, groups };
    }
    if (closing?.action === 'request.close') {
      const after = closing.after ?? {};
      const text = after['outcome'] === 'cancel' ? `Аннулировано: ${CANCEL_TEXT[String(after['reason'])] ?? 'причина не указана'}` : 'Закрыто: отмечено обработанным';
      return { text, by: closing.actor, at, groups: [] };
    }
    // «Хочу открыть группу» закрылась сама: её группу перевели в рабочий статус (миграция 060).
    const own = r.type === 'lead_group' ? groupBySourceRequest.get(r.id) : undefined;
    if (own && own.status !== 'Потенциальная' && r.status === DONE) {
      return { text: `Группа открыта: статус «${own.status}»`, by: null, at: null, groups: [{ id: own.id, code: groupCode(own.id) }] };
    }
    const groups = r.group_id !== null ? [{ id: r.group_id, code: groupCode(r.group_id) }] : [];
    const text = r.origin === 'таблица' ? 'Закрыто в таблице церкви' : 'Закрыто без записи в журнале';
    return { text, by: nonBlank(r.responsible), at: null, groups };
  };
  const otherItem = (r: DashboardRequest): OtherItem => ({
    id: r.id,
    ...(r.event_program_deleted ? { eventProgramDeleted: true } : {}),
    ...(r.replaced_by_request_id ? { replacedByRequestId: r.replaced_by_request_id } : {}),
    strange: strangeOfRequest(r),
    contactsHidden: false,
    type: r.type as OtherItem['type'],
    // «Открыть группу» и «дать дом» — один тип заявки; подпись уточняем по ответу анкеты.
    typeLabel: r.intake_intent === 'lead' ? 'Хочет стать ведущим'
      : r.type === 'lead_group' && r.mdg_status === 'home' ? 'Даёт дом для группы'
      : r.type === 'lead_group' && r.mdg_status === 'open' ? 'Хочет открыть группу'
      : TYPE_LABEL[r.type as OtherItem['type']] ?? 'Обращение',
    offer: r.type === 'lead_group' && (r.mdg_status === 'open' || r.mdg_status === 'home') ? r.mdg_status : null,
    gist: gistOf(r),
    // Разбор по справочникам нужен только открытым: закрытое уже разобрано или отложено людьми.
    reconcile: otherState(r) === 'open' ? reconcileOf(r, input.groups) : null,
    state: otherState(r),
    fio: nonBlank(r.fio) ?? 'Без имени',
    phone: displayPhone(r.phones, r.phone),
    ageLabel: nonBlank(r.age),
    place: nonBlank(r.place),
    status: r.status,
    source: sourceLabel(r.origin, r.source),
    waitingDays: daysSince(validIsoDate(r.date), today),
    callback: r.callback,
    responsible: nonBlank(r.responsible), responsibleId: r.responsible_id,
    note: joinParts([r.note, r.extra], ' | '),
    address: streetOf(r).text,
    schedule: scheduleOf(r).text,
    hobby: nonBlank(r.hobby), profession: nonBlank(r.profession), family: nonBlank(r.family), familyKind: r.family_kind ?? null, transport: r.transport ?? null,
    cancelReason: nonBlank(r.cancel_reason),
    original: originalFields(r), ...(r.profile_review ? { profileReview: true } : {}),
    table: tableFieldsOf(r),
    log: logOf(r, null),
    prospects: r.type === 'lead_group' && otherState(r) === 'open' ? prospectsOf(r) : null,
    pairs: r.type === 'lead_group' && otherState(r) === 'open' ? pairsOf(r) : null,
    ownGroup: ownGroupOf(r),
    // Аннулированная заявка «хочу в группу» без регистрации — тоже человек в «Людях» (ключ «r»).
    personKey: r.user_id !== null || r.person_id != null ? requestKey(r) : null,
    outcome: outcomeOf(r),
  });
  const otherOpen = otherAll.filter((r) => otherState(r) === 'open').map(otherItem)
    .sort((a, b) => Number(b.callback) - Number(a.callback) || (b.waitingDays ?? -1) - (a.waitingDays ?? -1) || a.id - b.id);
  // Аннулированные заявки на подбор всегда доступны для возврата в работу.
  const archivedOthers = otherAll.filter((r) => r.type !== 'join_group' && otherState(r) !== 'open')
    .sort((a, b) => b.id - a.id).slice(0, OTHER_CLOSED_LIMIT);
  const otherClosed = [...archivedOthers, ...otherAll.filter((r) => r.type === 'join_group')]
    .sort((a, b) => b.id - a.id).map(otherItem);

  requestItems.sort((a, b) =>
    (BUCKET_ORDER[a.bucket] ?? 99) - (BUCKET_ORDER[b.bucket] ?? 99)
    || (b.waitingDays ?? -1) - (a.waitingDays ?? -1)
    || a.id - b.id);

  // ── справочник: группы ────────────────────────────────────────────────────
  const plannedByGroup = new Map<number, GroupItem['plannedRequests']>();
  for (const [groupId, requestIds] of plan.takenBy) {
    const list: GroupItem['plannedRequests'] = [];
    for (const id of requestIds) {
      const entry = plan.entries.get(id);
      const pr = planRequests.get(id);
      if (entry?.kind !== 'proposal' || !pr) continue;
      const src = joinById.get(id);
      list.push({ id, fio: pr.fio, ageLabel: nonBlank(src?.age), place: pr.place, confidence: entry.confidence });
    }
    plannedByGroup.set(groupId, list);
  }

  // Состав групп: направленные через сервис (заявка «Исполнена» с группой) и внесённые вручную (ссылки на справочник людей).
  // Внутри одной группы один ключ справочника даёт одну строку.
  const membersByGroup = new Map<number, Map<string, GroupMember>>();
  const groupMembers = (groupId: number): Map<string, GroupMember> => {
    const existing = membersByGroup.get(groupId);
    if (existing) return existing;
    const members = new Map<string, GroupMember>();
    membersByGroup.set(groupId, members);
    return members;
  };
  for (const m of input.participations?.active ?? []) {
    groupMembers(m.group_id).set(m.personKey, {
      membershipKey: m.membershipKey,
      kind: m.manualId === null ? 'placed' : 'manual', id: m.id, personKey: m.personKey,
      fio: nonBlank(m.full_name) ?? 'Без имени', phone: nonBlank(formatPhone(nonBlank(m.phone))),
      date: m.manualId === null ? m.placedOn : m.joined_on, note: nonBlank(m.note),
      alsoIn: [], strange: strangeOf(m.personKey),
      ...(m.manualId !== null && m.placementRequestId !== null
        ? { placement: { requestId: m.placementRequestId, date: m.placedOn } } : {}),
    });
  }
  // Фикстуры без общего представления передают только ручной состав и заявки.
  for (const m of input.participations ? [] : input.members ?? []) {
    groupMembers(m.group_id).set(m.personKey, {
      kind: 'manual', id: m.id, personKey: m.personKey, fio: nonBlank(m.full_name) ?? 'Без имени',
      phone: nonBlank(formatPhone(nonBlank(m.phone))), date: validIsoDate(m.joined_on), note: nonBlank(m.note), alsoIn: [],
      strange: strangeOf(m.personKey),
    });
  }
  for (const r of input.participations ? [] : joinRequests) {
    if (r.status !== DONE || r.group_id === null) continue;
    const key = requestKey(r);
    const approved = (auditByRequest.get(r.id) ?? []).filter((a) => a.action === 'request.approve').at(-1);
    const date = approved?.at ? localIsoDate(approved.at, timeZone) : null;
    const members = groupMembers(r.group_id);
    const current = members.get(key);
    const previous = current?.kind === 'placed' ? { requestId: current.id, date: current.date } : current?.placement;
    if (previous && ((previous.date ?? '') > (date ?? '')
      || (previous.date === date && previous.requestId >= r.id))) continue;
    if (current?.kind === 'manual') {
      current.placement = { requestId: r.id, date };
      continue;
    }
    members.set(key, {
      kind: 'placed', id: r.id, personKey: key, fio: nonBlank(r.fio) ?? 'Без имени', phone: displayPhone(r.phones, r.phone),
      date, note: null, alsoIn: [],
      strange: strangeOf(key),
    });
  }
  // «Есть и в другой группе»: тот же человек по телефону, а без телефона — по ключу справочника.
  const identOf = (m: GroupMember): string => {
    const digits = (m.phone ?? '').replace(/\D/g, '');
    return digits.length >= 10 ? `t:${digits.slice(-10)}` : `k:${m.personKey}`;
  };
  const groupsOfIdent = new Map<string, Set<number>>();
  const groupsOfPerson = new Map<string, Set<number>>();
  for (const [groupId, list] of membersByGroup) {
    for (const m of list.values()) {
      groupsOfIdent.set(identOf(m), (groupsOfIdent.get(identOf(m)) ?? new Set<number>()).add(groupId));
      groupsOfPerson.set(m.personKey, (groupsOfPerson.get(m.personKey) ?? new Set<number>()).add(groupId));
    }
  }
  for (const [groupId, list] of membersByGroup) {
    for (const m of list.values()) {
      m.alsoIn = [...(groupsOfIdent.get(identOf(m)) ?? [])].filter((id) => id !== groupId).sort((x, y) => x - y).map(groupCode);
    }
  }
  const memberOrder = (m: GroupMember): number => (m.kind === 'placed' ? 0 : 1);
  const groupCodesOf = (key: string): string[] => [...(groupsOfPerson.get(key) ?? [])].sort((x, y) => x - y).map(groupCode);
  // Где человек ведущий или соведущий: обратная сторона ссылок группы на людей. Ключ — как в «Людях» («u12», «p7»).
  const leadsByKey = new Map<string, PersonItem['leads']>();
  for (const g of input.groups) {
    const put = (key: string | null, role: 'leader' | 'coLeader') => {
      if (key) leadsByKey.set(key, [...(leadsByKey.get(key) ?? []), { groupId: g.id, code: groupCode(g.id), role }]);
    };
    put(g.leader_user_id ? `u${g.leader_user_id}` : g.leader_person_id ? `p${g.leader_person_id}` : null, 'leader');
    put(g.co_leader_user_id ? `u${g.co_leader_user_id}` : g.co_leader_person_id ? `p${g.co_leader_person_id}` : null, 'coLeader');
  }
  const leadsOf = (key: string): PersonItem['leads'] => leadsByKey.get(key) ?? [];
  // Заявки человека — для переходов из его карточки. Типы подписываем так же, как в списках.
  const requestRef = (r: DashboardRequest): PersonItem['requests'][number] => ({
    id: r.id,
    kind: r.type === 'join_group' ? 'join' : r.type === 'lead_group' ? 'lead' : 'other',
    label: r.type === 'join_group' ? 'Заявка в группу' : (TYPE_LABEL[r.type as OtherItem['type']] ?? 'Обращение'),
    state: otherState(r),
    ...(botNoticesOfId(r.id) ? { botNotices: botNoticesOfId(r.id)! } : {}),
  });
  // Заявки человека по его ключу (регистрация или карточка), свежие первыми.
  const requestsByKey = new Map<string, PersonItem['requests']>();
  for (const r of [...input.requests].sort((a, b) => b.id - a.id)) {
    if (r.user_id === null && r.person_id == null) continue;
    const key = requestKey(r);
    requestsByKey.set(key, [...(requestsByKey.get(key) ?? []), requestRef(r)]);
  }

  // ── ответ ведущего боту ───────────────────────────────────────────────────
  // Ведущему досылаем вопросы «когда собирается группа» и «где встречи». Ответ в карточку группы сам не переносится:
  // координатор сверяет его и правит группу. Ведущего находим по связи с регистрацией, а без неё — по телефону группы,
  // но только среди ответивших «веду группу»: у ищущего тот же вопрос про время значит его пожелание, а не время группы.
  const participantById = new Map(input.participants.map((u) => [u.id, u]));
  const leaderByPhone = new Map<string, RegisteredParticipant>();
  for (const u of input.participants) {
    const ident = u.mdg_status === 'leader' ? phoneIdent(u.phone) : null;
    if (ident !== null) leaderByPhone.set(ident, u);
  }
  const leaderAnswerOf = (g: DashboardGroup): GroupItem['leaderAnswer'] => {
    const byPhone = [g.phone, ...g.phones].map(phoneIdent).find((i) => i !== null && leaderByPhone.has(i));
    const u = (g.leader_user_id ? participantById.get(g.leader_user_id) : undefined) ?? (byPhone ? leaderByPhone.get(byPhone) : undefined);
    const schedule = nonBlank(u?.schedule);
    const address = nonBlank(u?.address);
    return schedule || address ? { schedule, address } : null;
  };

  // ── ведущие как люди из «Людей» ──────────────────────────────────────────
  // Телефон связанного ведущего или соведущего берётся из его карточки: номер правят там, а не в группе. Записанный в
  // группе номер остаётся запасным — пока человек не выбран, его карточку удалили или номера в ней нет.
  const personById = new Map((input.persons ?? []).map((p) => [p.id, p]));
  const keyOf = (userId: number | null, personId: number | null): string | null =>
    userId ? `u${userId}` : personId ? `p${personId}` : null;
  const linkedPhone = (userId: number | null, personId: number | null): string | null => {
    const found = userId ? participantById.get(userId) : personId ? personById.get(personId) : undefined;
    return nonBlank(formatPhone(nonBlank(found?.phone)));
  };

  const groupItems: GroupItem[] = input.groups.map((g) => {
    const p = planGroupById.get(g.id)!;
    const b = brief(g.id)!;
    return {
      ...b,
      coLeader: nonBlank(g.co_leader),
      phone: linkedPhone(g.leader_user_id, g.leader_person_id) ?? displayPhone(g.phones, g.phone),
      coLeaderPhone: linkedPhone(g.co_leader_user_id, g.co_leader_person_id) ?? nonBlank(formatPhone(nonBlank(g.co_leader_phone))),
      address: nonBlank(g.address),
      ageText: nonBlank(g.age),
      ages: groupAgeFilterCategories(g.age),
      days: [...p.days],
      slot: p.slot,
      status: g.status,
      acceptsNew: p.acceptsNew,
      openToNew: nonBlank(g.open_to_new),
      capacityOwn: g.capacity,
      training: nonBlank(g.training),
      checked: g.checked === true,
      campaignRegistered: g.campaign_registered,
      campaignOnly: g.campaign_only,
      doNotRefer: p.doNotRefer,
      chamber: g.chamber,
      contactsHidden: false,
      composition: nonBlank(g.composition),
      coordinator: nonBlank(g.coordinator), coordinatorId: g.coordinator_id,
      verifiedDaysAgo: p.verifiedDaysAgo,
      openedOn: validIsoDate(g.opened_on),
      comment: nonBlank(g.comment),
      health: groupHealth(g, p),
      addressGeo: geoStateOf(g.address),
      coords: coordsOf(g.address),
      placedNew: input.placedNew?.get(g.id) ?? 0,
      leaderKey: keyOf(g.leader_user_id, g.leader_person_id),
      coLeaderKey: keyOf(g.co_leader_user_id, g.co_leader_person_id),
      leaderAnswer: leaderAnswerOf(g),
      plannedRequests: plannedByGroup.get(g.id) ?? [],
      members: [...(membersByGroup.get(g.id)?.values() ?? [])].sort((a, b) => memberOrder(a) - memberOrder(b)),
    };
  });

  // ── справочник: люди ──────────────────────────────────────────────────────
  // Заявка в группу человека: несколько — показываем самую свежую (больший id).
  const joinRequestByKey = new Map<string, DashboardRequest>();
  for (const r of joinRequests) {
    if (r.user_id === null && r.person_id == null) continue;
    const key = requestKey(r);
    if (r.id > (joinRequestByKey.get(key)?.id ?? 0)) joinRequestByKey.set(key, r);
  }

  // Участники команды — люди из «Людей» (миграция 056): в карточке человека видно, что он в команде и с какими ролями.
  const teamByKey = new Map(input.coordinators.filter((c) => c.person_key).map((c) => [c.person_key!, { coordinatorId: c.id, role: c.role }]));
  const teamOf = (key: string) => teamByKey.get(key) ?? null;

  const people: PersonItem[] = [];
  for (const u of input.participants) {
    people.push({
      key: `u${u.id}`,
      strange: strangeOf(`u${u.id}`),
      gender: genderOf(`u${u.id}`, u.full_name),
      team: teamOf(`u${u.id}`),
      contactsHidden: false,
      personId: null,
      groups: groupCodesOf(`u${u.id}`),
      leads: leadsOf(`u${u.id}`),
      requests: requestsByKey.get(`u${u.id}`) ?? [],
      fio: nonBlank(u.full_name) ?? 'Без имени',
      phone: nonBlank(formatPhone(nonBlank(u.phone))),
      ageLabel: nonBlank(u.age),
      district: engine.resolveDistrict(nonBlank(u.location), metroIndex),
      place: nonBlank(u.location),
      address: nonBlank(u.address),
      schedule: nonBlank(u.schedule),
      hobby: nonBlank(u.hobby), profession: nonBlank(u.profession), family: nonBlank(u.family), familyKind: u.family_kind ?? null, transport: u.transport ?? null, note: nonBlank(u.note),
      relatives: [], relativeHints: [],
      church: nonBlank(u.church), leaderName: nonBlank(u.leader_name),
      preferredContact: u.preferred_contact ? (CONTACT_LABEL[u.preferred_contact] ?? u.preferred_contact) : null,
      addressGeo: geoStateOf(u.address),
      // Заведённый служителем вручную: платформа в записи условная, чата с ботом нет.
      from: !u.has_chat ? 'Форма регистрации' : u.platform === 'max' ? 'Бот · MAX' : 'Бот · Telegram',
      userId: u.id,
      registrationNo: u.registration_no ?? null,
      mdgLabel: (u.mdg_status && MDG_LABELS[u.mdg_status]) || MDG_NO_ANSWER,
      date: localIsoDate(new Date(u.registered_at), options.timeZone ?? DEFAULT_TIME_ZONE),
      requestId: joinRequestByKey.get(`u${u.id}`)?.id ?? null,
      // Дата по поясу кампании, а не toISOString(): выдача в половине первого ночи по Москве иначе ушла бы во вчера.
      kitIssuedOn: u.kit_issued_at ? localIsoDate(new Date(u.kit_issued_at), options.timeZone ?? DEFAULT_TIME_ZONE) : null,
    });
  }
  // Старая заявка без человека (до миграции 057 и без карточки) — человек «из заявки», как раньше.
  for (const r of joinRequests) {
    if (r.user_id !== null || r.person_id != null) continue;
    const pr = planRequests.get(r.id)!;
    people.push({
      key: `r${r.id}`,
      strange: strangeOfRequest(r),
      gender: genderOf(`r${r.id}`, r.fio),
      team: null,
      contactsHidden: false,
      personId: null,
      groups: groupCodesOf(`r${r.id}`),
      leads: leadsOf(`r${r.id}`),
      requests: [requestRef(r)],
      fio: pr.fio,
      phone: displayPhone(r.phones, r.phone),
      ageLabel: nonBlank(r.age),
      district: pr.district,
      place: nonBlank(r.place),
      address: streetOf(r).text,
      schedule: scheduleOf(r).text,
      hobby: nonBlank(r.hobby), profession: nonBlank(r.profession), family: nonBlank(r.family), familyKind: r.family_kind ?? null, transport: r.transport ?? null, note: nonBlank(r.note),
      relatives: [], relativeHints: [],
      church: null, leaderName: null, preferredContact: null,
      addressGeo: geoStateOf(streetOf(r).text),
      from: sourceLabel(r.origin, r.source),
      userId: r.user_id,
      registrationNo: null,
      mdgLabel: `Заявка: ${BUCKET_NAMES[bucketById.get(r.id)!]}`,
      date: validIsoDate(r.date),
      requestId: r.id,
      kitIssuedOn: null,
    });
  }
  // Карточки: внесённые вручную, заведённые по заявке без регистрации, участники команды и ведущие (миграции 056, 057).
  for (const p of input.persons ?? []) {
    const key = `p${p.id}`;
    // Человек с заявкой в группу: «откуда» и «Малая группа» — по ней, как у регистрации.
    const join = joinRequestByKey.get(key);
    people.push({
      key: `p${p.id}`,
      strange: strangeOf(`p${p.id}`),
      gender: genderOf(`p${p.id}`, p.full_name),
      team: teamOf(`p${p.id}`),
      contactsHidden: false,
      personId: p.id,
      groups: groupCodesOf(`p${p.id}`),
      leads: leadsOf(`p${p.id}`),
      requests: requestsByKey.get(key) ?? [],
      fio: nonBlank(p.full_name) ?? 'Без имени',
      phone: nonBlank(formatPhone(nonBlank(p.phone))),
      ageLabel: nonBlank(p.age),
      district: engine.resolveDistrict(nonBlank(p.place), metroIndex),
      place: nonBlank(p.place),
      address: nonBlank(p.address),
      schedule: nonBlank(p.schedule),
      hobby: nonBlank(p.hobby), profession: nonBlank(p.profession), family: nonBlank(p.family), familyKind: p.family_kind ?? null, transport: p.transport ?? null, note: nonBlank(p.note),
      relatives: [], relativeHints: [],
      church: null, leaderName: null, preferredContact: null,
      addressGeo: geoStateOf(p.address),
      from: join ? sourceLabel(join.origin, join.source) : 'Внесён вручную',
      userId: null,
      registrationNo: null,
      mdgLabel: join ? `Заявка: ${BUCKET_NAMES[bucketById.get(join.id)!]}` : 'Не спрошено',
      date: join ? validIsoDate(join.date) : localIsoDate(new Date(p.created_at), options.timeZone ?? DEFAULT_TIME_ZONE),
      requestId: join?.id ?? null,
      kitIssuedOn: null,
    });
  }
  const peopleIndex = new Map(people.map((p) => [p.key, p]));
  for (const h of input.participations?.previous ?? []) {
    const p = peopleIndex.get(h.personKey);
    if (!p) continue;
    (p.participationHistory ??= []).push({
      code: groupCode(h.group_id), joinedOn: h.joinedOn, endedOn: h.endedOn, reason: h.reason,
    });
  }
  people.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || a.key.localeCompare(b.key));
  // Родственники (миграция 071): связи — обеим сторонам, подсказки — однофамильцам с тем же телефоном или адресом.
  {
    const names = new Map(people.map((p) => [p.key, p.fio]));
    const relatives = relativesByPerson(input.relatives ?? [], names);
    const related = new Set((input.relatives ?? []).map((r) => pairKey(r.a_key, r.b_key)));
    const hints = relativeHints(people, related);
    for (const p of people) {
      p.relatives = relatives.get(p.key) ?? [];
      p.relativeHints = hints.get(p.key) ?? [];
    }
    // Карточке заявки — короткий список родственников её человека: экран заявок «Людей» не читает.
    for (const r of requestItems) r.relatives = relatives.get(r.personKey) ?? [];
  }

  // ── справочник: координаторы ──────────────────────────────────────────────
  const coordinatorItems: CoordinatorItem[] = input.coordinators.map((c) => {
    const name = c.name.trim().toLowerCase();
    const own = planGroups.filter((p) => {
      const g = sourceGroupById.get(p.id);
      return g?.coordinator_id === undefined ? g?.coordinator?.trim().toLowerCase() === name : g.coordinator_id === c.id;
    });
    return {
      id: c.id,
      name: c.name,
      personKey: c.person_key ?? null,
      phone: c.phone ?? null,
      role: c.role,
      roleIds: c.role_ids,
      groups: own.length,
      people: own.reduce((sum, p) => sum + (p.people ?? 0), 0),
      verified30: own.filter((p) => p.verifiedDaysAgo !== null && p.verifiedDaysAgo <= FRESH_FEEDBACK_DAYS).length,
    };
  });

  // Ждут подбора: у открытой заявки есть что предложить, но предложение ещё не сохранено
  // (новая заявка или прежнее стало недоступно). Их и подбирает кнопка или автоматический запуск.
  let waiting = 0;
  let saved = 0;
  for (const r of openRequests) {
    const entry = plan.entries.get(r.id);
    if (entry?.kind !== 'proposal') continue;
    if (input.activeProposals?.get(r.id)?.groupId === entry.main.groupId && !dataChanged.has(r.id)) saved += 1;
    else waiting += 1;
  }
  // Утверждено сегодня: записи журнала с датой «сегодня» в поясе сервиса.
  const approvedToday = (input.audit ?? []).filter(
    (a) => a.action === 'request.approve' && localIsoDate(a.at, timeZone) === today,
  ).length;

  const views: Views = {
    team: buildTeam(requestItems, [...(input.activity ?? [])], generatedAt, [...otherOpen, ...otherClosed]),
    today: {
      generatedAt,
      counters,
      approvedToday,
      // «Распределено X из Y»: отказ из знаменателя убираем — человек ушёл, распределять его не надо.
      assigned: counters.ready + counters.callback + counters.done,
      total: joinRequests.length - counters.cancelled,
      // Общее число без вычитаний: исполненные остаются в нём. «Другие обращения» берём из полного списка, а не из
      // урезанного списка закрытых (OTHER_CLOSED_LIMIT): иначе число росло бы и падало с лимитом.
      // Аннулированные «хочу в группу» есть и в joinRequests, и в otherAll: считаем только обращения не из подбора.
      requestsAll: joinRequests.length + nonJoin.length,
      requestsDone: counters.done + nonJoin.filter((r) => otherState(r) === 'done').length,
      ageColumns: summary.ageColumns,
      matrix: summary.matrix,
      clusters: summary.clusters,
      singles: summary.singles,
    },
    requests: {
      generatedAt,
      matching: { auto: input.matching?.auto ?? false, notify: input.matching?.notify ?? false, fioResend: input.matching?.fioResend ?? 0, lastRun: input.matching?.lastRun ?? null, waiting, saved },
      items: requestItems,
      counters,
      others: [...otherOpen, ...otherClosed],
      assistant: { available: input.assistant?.available ?? false, enabled: input.assistant?.enabled ?? false, pending: assistantCandidates.length, review: [...reviewed, ...unreviewed] },
    },
    groups: { generatedAt, items: groupItems },
    people: { generatedAt, items: people },
    coordinators: { generatedAt, items: coordinatorItems },
    groupDrafts: new Map(input.requests.map((r) => [r.id, groupDraftOf(r)])),
    groupFit: (requestId) => {
      const pr = planRequests.get(requestId);
      if (!pr) return null;
      return { items: planGroups.map((g) => ({ groupId: g.id, ...engine.fitGroup(pr, g, settings) })) };
    },
  };
  const openGroupIds = new Set(planGroups.filter(groupTakesPeople).map((g) => g.id));
  return { views, plan, openRequestIds: openRequests.map((r) => r.id), signatures, snapshots, assistantCandidates, openGroupIds };
}

/**
 * Здоровье группы: 100 баллов по полям, которые уже есть в базе (этап A). Пункты и вес
 * показываем человеку, поэтому подписи — это и есть подсказка, что именно исправить.
 */
function groupHealth(g: DashboardGroup, p: PlanGroup): { score: number; items: HealthItem[] } {
  const items: HealthItem[] = [
    { ok: nonBlank(g.leader) !== null, label: 'Ведущий указан', points: 10 },
    { ok: displayPhone(g.phones, g.phone) !== null, label: 'Телефон ведущего', points: 15 },
    { ok: p.days.length > 0 && p.slot !== null, label: 'День и время', points: 20 },
    { ok: g.district !== 'Не указан' && p.metro !== null, label: 'Район и метро', points: 15 },
    {
      ok: p.verifiedDaysAgo !== null && p.verifiedDaysAgo <= FRESH_FEEDBACK_DAYS,
      label: 'Обратная связь за 30 дней',
      points: 30,
    },
    { ok: g.people !== null, label: 'Число участников указано', points: 10 },
  ];
  return { score: items.reduce((sum, i) => sum + (i.ok ? i.points : 0), 0), items };
}
