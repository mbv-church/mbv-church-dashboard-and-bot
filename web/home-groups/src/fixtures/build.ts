/**
 * Сборка представлений контракта из сырых данных (raw.ts) для режима фикстур.
 *
 * Это НЕ серверный движок подбора, а упрощённая копия его идей: нужна только затем, чтобы
 * счётчики, матрица, корзины и карточки в демо-данных сходились между собой. Если сервер
 * считает иначе, правда — на сервере.
 */
import type {
  AssistantReviewItem, AssistantStatus,
  Bucket,
  Candidate,
  GroupDay,
  CellLevel,
  Cluster,
  CoordinatorItem,
  CoordinatorsView,
  Counters,
  DataChange,
  GroupBrief,
  GroupItem,
  GroupMember,
  GroupsView,
  HealthItem,
  MatchingStatus,
  MatrixRow,
  NoPlan,
  PeopleView,
  PersonItem,
  Proposal,
  Reason,
  RequestItem,
  RequestsView,
  Single,
  TodayView,
} from '@contracts';
import {
  AGE_COLUMNS,
  COORDINATOR_ROLES,
  DEMO_TEAM_ROLES,
  DISTRICTS,
  GENERATED_AT,
  NEIGHBORS,
  RAW_EXTRA_PEOPLE,
  RAW_GROUPS,
  RAW_REQUESTS,
  SERVANTS,
  UNKNOWN_AGE,
  UNKNOWN_DISTRICT,
  type RawGroup,
  type RawRequest,
} from './raw';
import { RAW_MANUAL_MEMBERS } from './members';
import { buildOthers, emptyTable } from './others';
import { requestExtras } from './requestExtras';
import { demoStrangeOf, STRANGE_NO_PLAN } from './strange';
import { demoGenderOf } from './gender';

const DEFAULT_CAPACITY = 10;
const WEIGHTS = { district: 40, age: 25, time: 20, street: 15 };
/** Порог уверенности, ниже которого заявка уходит в «Нужна помощь». */
const CONFIDENCE_THRESHOLD = 60;
/**
 * Заявки, у которых данные изменились после закрепления подбора (для демо и тестов), и что именно изменилось.
 * Два вида: подробный список (человек уточнил район и возраст) и `null` — предложение посчитано до того,
 * как сервер стал хранить снимок данных, поэтому известно лишь, что что-то изменилось.
 */
const DATA_CHANGES: ReadonlyMap<number, DataChange[] | null> = new Map([
  [
    2,
    [
      { field: 'Район', before: 'Выборгский', after: 'Приморский' },
      { field: 'Возраст', before: '36–45', after: '26–35' },
    ],
  ],
  [3, null],
]);

const capOf = (g: RawGroup): number => g.capacity ?? DEFAULT_CAPACITY;
const freeOf = (g: RawGroup): number => Math.max(0, capOf(g) - (g.people ?? 0));
const accepting = (g: RawGroup): boolean => g.status === 'Функционирует' && g.acceptsNew && !g.doNotRefer && !g.chamber;

/** Демо-координаты: около центра района группы, со сдвигом по номеру, чтобы метки не слипались. */
const DEMO_CENTERS: Record<string, [number, number]> = {
  Приморский: [60.0, 30.25], Выборгский: [60.04, 30.33], Центральный: [59.93, 30.36], Калининский: [60.0, 30.4],
  Невский: [59.88, 30.46], Красногвардейский: [59.95, 30.47], Московский: [59.85, 30.32], Петроградский: [59.96, 30.3],
};
function demoCoords(g: RawGroup): { lat: number; lon: number } {
  const [lat, lon] = DEMO_CENTERS[g.district] ?? [59.93, 30.31];
  return { lat: lat + ((g.id * 37) % 11 - 5) * 0.004, lon: lon + ((g.id * 53) % 11 - 5) * 0.006 };
}

export function groupBrief(g: RawGroup): GroupBrief {
  return {
    id: g.id,
    no: g.no,
    code: `ДГ-${String(g.no ?? 100 + g.id).padStart(4, '0')}`,
    leader: g.leader,
    district: g.district,
    metro: g.metro,
    whenText: g.day ? (g.slot ? `${g.day} — ${g.slot}` : g.day) : null,
    people: g.people,
    capacity: capOf(g),
    free: freeOf(g),
    direction: g.direction,
    isNew: g.isNew,
    // «Увядший листочек»: людей нет (потенциальные и закрытые не в счёт), как считает сервер.
    empty: g.status !== 'Потенциальная' && g.status !== 'Закрыта' && (g.people ?? 0) === 0,
  };
}

interface Scored {
  g: RawGroup;
  score: number;
  reasons: Reason[];
}

interface Known {
  district: boolean;
  age: boolean;
  time: boolean;
  street: boolean;
}

function knownOf(r: RawRequest): Known {
  return { district: !!r.district, age: !!r.age, time: r.days.length > 0 || !!r.slot, street: !!r.street };
}
const knownCount = (k: Known): number => Object.values(k).filter(Boolean).length;

/** Оценка всех подходящих групп для заявки; параметры, которых нет у человека, не учитываются. */
function rank(r: RawRequest, groups: RawGroup[]): Scored[] {
  const known = knownOf(r);
  const out: Scored[] = [];
  for (const g of groups) {
    if (!accepting(g) || freeOf(g) <= 0) continue;
    if (!g.ages.includes(r.age)) continue;
    let dist = 0;
    if (known.district) {
      if (g.district === r.district) dist = 1;
      else if ((NEIGHBORS[r.district ?? ''] ?? []).includes(g.district)) dist = 0.5;
      else continue;
    }
    const reasons: Reason[] = [];
    let sum = 0;
    let wsum = 0;
    if (known.district) {
      sum += WEIGHTS.district * dist;
      wsum += WEIGHTS.district;
      reasons.push(dist === 1 ? { tone: 'good', text: 'тот же район' } : { tone: 'neutral', text: 'соседний район' });
    }
    sum += WEIGHTS.age;
    wsum += WEIGHTS.age;
    reasons.push({ tone: 'good', text: 'возраст подходит' });
    if (known.time) {
      let s: number;
      if (!g.day) {
        s = 0.5;
        reasons.push({ tone: 'neutral', text: 'у группы не указано время' });
      } else {
        const parts: number[] = [];
        if (r.days.length) parts.push(r.days.includes(g.day) ? 1 : 0);
        if (r.slot) parts.push(r.slot === g.slot ? 1 : 0);
        s = parts.reduce((a, b) => a + b, 0) / parts.length;
        const when = `${g.day}, ${g.slot ?? ''}`.replace(/, $/, '');
        reasons.push({
          tone: s === 1 ? 'good' : s > 0 ? 'neutral' : 'bad',
          text: s === 1 ? `время совпало: ${when}` : s > 0 ? `время частично: ${when}` : `время не совпало: ${when}`,
        });
      }
      sum += WEIGHTS.time * s;
      wsum += WEIGHTS.time;
    }
    if (known.street) {
      let s: number;
      if (!g.street) {
        s = 0.5;
        reasons.push({ tone: 'neutral', text: 'у группы нет улицы' });
      } else if (g.street === r.street) {
        s = 1;
        reasons.push({ tone: 'good', text: 'та же улица' });
      } else {
        s = 0;
        reasons.push({ tone: 'plain', text: 'другая улица' });
      }
      sum += WEIGHTS.street * s;
      wsum += WEIGHTS.street;
    }
    let score = (sum / wsum) * 100;
    if ((g.verifiedDaysAgo ?? 999) > 30) {
      score -= 5;
      reasons.push({
        tone: 'neutral',
        text: g.verifiedDaysAgo == null ? 'не проверялась' : `не проверялась ${g.verifiedDaysAgo} дн.`,
      });
    }
    if (freeOf(g) <= 1) {
      score -= 3;
      reasons.push({ tone: 'neutral', text: 'почти заполнена' });
    }
    out.push({ g, score: Math.max(0, Math.round(score)), reasons });
  }
  return out.sort((a, b) => b.score - a.score);
}

const toCandidate = (s: Scored, confidence: number | null): Candidate => ({
  group: groupBrief(s.g),
  score: s.score,
  confidence,
  reasons: s.reasons,
});

interface PlanEntry {
  proposal: Proposal | null;
  noPlan: NoPlan | null;
  responsible: string;
}

interface Plan {
  byRequest: Map<number, PlanEntry>;
  takenBy: Map<number, number[]>;
}

const isOpen = (r: RawRequest): boolean => !r.cancelled && r.status !== 'Исполнена';

/** План на всю очередь: сначала заявки с наименьшим числом вариантов, место отдаём по очереди. */
export function buildPlan(requests: RawRequest[] = RAW_REQUESTS, groups: RawGroup[] = RAW_GROUPS): Plan {
  const remaining = new Map(groups.map((g) => [g.id, freeOf(g)]));
  const open = requests.filter(isOpen);
  const info = open.map((r) => ({ r, ranked: rank(r, groups) }));
  info.sort(
    (a, b) => a.ranked.length - b.ranked.length || (b.ranked[0]?.score ?? 0) - (a.ranked[0]?.score ?? 0),
  );
  const byRequest = new Map<number, PlanEntry>();
  const takenBy = new Map<number, number[]>();
  const names = new Map(requests.map((r) => [r.id, r.fio]));

  for (const { r, ranked } of info) {
    if (!r.district) {
      byRequest.set(r.id, {
        proposal: null,
        noPlan: { code: 'place', reason: 'Место не распознано' },
        responsible: '',
      });
      continue;
    }
    const avail = ranked.filter((c) => (remaining.get(c.g.id) ?? 0) > 0);
    if (!avail.length) {
      const taken = ranked.length > 0;
      byRequest.set(r.id, {
        proposal: null,
        noPlan: {
          code: taken ? 'taken' : 'nogroup',
          reason: taken
            ? 'Свободные места разобраны другими заявками'
            : 'В районе нет групп, подходящих по возрасту',
        },
        responsible: '',
      });
      continue;
    }
    // Чуть предпочитаем менее заполненную группу при близких оценках.
    const adj = (c: Scored) => c.score + (1 - (c.g.people ?? 0) / capOf(c.g)) * 6;
    const sorted = [...avail].sort((a, b) => adj(b) - adj(a));
    const pick = sorted[0]!;
    remaining.set(pick.g.id, (remaining.get(pick.g.id) ?? 0) - 1);
    takenBy.set(pick.g.id, [...(takenBy.get(pick.g.id) ?? []), r.id]);

    const best = ranked[0]!;
    let displaced: Proposal['displaced'] = null;
    if (best.g.id !== pick.g.id && (remaining.get(best.g.id) ?? 0) <= 0) {
      displaced = {
        group: groupBrief(best.g),
        takenBy: (takenBy.get(best.g.id) ?? []).map((id) => names.get(id) ?? ''),
      };
    }
    const kn = knownCount(knownOf(r));
    // Уверенность — у главной и у запасных, одной формулой (как отдаёт сервер).
    const confidenceOf = (c: Scored) => Math.round(c.score * (0.55 + 0.45 * (kn / 4)));
    const confidence = confidenceOf(pick);
    byRequest.set(r.id, {
      proposal: {
        // Закреплены предложения для заявок, которые ждут давно: их подбор уже запускали.
        saved: (r.waitingDays ?? 0) >= 2,
        // У пары закреплённых заявок после закрепления поправили данные: так в демо видна метка
        // «Данные изменились». Свежий расчёт «изменившихся данных» не имеет, поэтому только saved.
        dataChanged: (r.waitingDays ?? 0) >= 2 && DATA_CHANGES.has(r.id),
        // У свежего расчёта и у закреплённого с прежними данными подробностей нет (как отдаёт сервер).
        changes: (r.waitingDays ?? 0) >= 2 ? (DATA_CHANGES.get(r.id) ?? null) : null,
        // В фикстурах предложения всегда считает сервис: языковой модели («agent») здесь нет.
        source: 'script',
        main: toCandidate(pick, confidence),
        knownParams: kn,
        alternatives: sorted.slice(1, 3).map((c) => toCandidate(c, confidenceOf(c))),
        displaced,
      },
      noPlan: null,
      responsible: '',
    });
  }

  // Ответственный назначается по нагрузке.
  const load = new Map(SERVANTS.map((s) => [s, 0]));
  [...open]
    .sort((a, b) => a.id - b.id)
    .forEach((r) => {
      const who = [...SERVANTS].sort((a, b) => (load.get(a) ?? 0) - (load.get(b) ?? 0))[0]!;
      load.set(who, (load.get(who) ?? 0) + 1);
      const entry = byRequest.get(r.id);
      if (entry) entry.responsible = who;
    });
  return { byRequest, takenBy };
}

function bucketOf(r: RawRequest, entry: PlanEntry | undefined): Bucket {
  if (r.cancelled) return 'cancelled';
  if (r.status === 'Исполнена') return 'done';
  const p = entry?.proposal;
  if (!p || (p.main.confidence ?? 0) < CONFIDENCE_THRESHOLD) return 'human';
  return r.callback ? 'callback' : 'ready';
}

const BUCKET_ORDER: Record<Bucket, number> = { callback: 0, ready: 1, human: 2, done: 3, cancelled: 4 };

function countersOf(items: { bucket: Bucket }[]): Counters {
  const c: Counters = { ready: 0, callback: 0, human: 0, done: 0, cancelled: 0 };
  for (const it of items) c[it.bucket]++;
  return c;
}

export function buildRequests(): RequestsView {
  const plan = buildPlan();
  const all: RequestItem[] = RAW_REQUESTS.map((r) => {
    const entry = plan.byRequest.get(r.id);
    const fin = r.finalGroupId != null ? RAW_GROUPS.find((x) => x.id === r.finalGroupId) : undefined;
    const strange = demoStrangeOf(r.phone, `r${r.id}`);
    const gender = demoGenderOf(`r${r.id}`, r.fio);
    const bucket = bucketOf(r, entry);
    // Как у сервера: открытую заявку с меткой в автоматический подбор не берут, ей нужна ручная группа.
    const held = strange !== null && bucket !== 'done' && bucket !== 'cancelled';
    return {
      contactsHidden: false,
      strange,
      gender,
      id: r.id,
      personKey: `r${r.id}`,
      relatives: [],
      fio: r.fio,
      phone: r.phone,
      ageLabel: r.ageLabel || null,
      place: r.place,
      district: r.district,
      days: r.days,
      slot: r.slot,
      street: r.street,
      // В демо у адресов, которые есть, координаты «найдены»; у заявки без адреса статуса нет.
      streetGeo: r.street ? 'found' : null,
      hobby: null,
      profession: null,
      family: null,
      familyKind: null,
      source: r.source,
      status: r.status,
      bucket: held ? 'human' : bucket,
      ...(bucket === 'done' || bucket === 'cancelled' ? {} : {
        cancelPreview: { createdOn: dateMinus(r.waitingDays ?? 0)!, returnedOn: null, version: `${r.id}:0` },
      }),
      callback: r.callback,
      waitingDays: r.waitingDays,
      dataFill: [!!r.district, !!r.age, r.days.length > 0 || !!r.slot, !!r.street],
      proposal: held ? null : (entry?.proposal ?? null),
      noPlan: held ? STRANGE_NO_PLAN : (entry?.noPlan ?? null),
      ...requestExtras(r),
      finalGroup: fin ? groupBrief(fin) : null,
      ownGroup: null,
      finalGroupText: r.finalGroupText,
      responsible: entry?.responsible || null,
      note: r.note,
      table: emptyTable(r.note),
      log: r.log,
    };
  });
  const counters = countersOf(all);
  const items = all
    .filter((x) => x.bucket !== 'cancelled')
    .sort((a, b) => BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket]);
  // В фикстурах подбор не запускали: ждёт каждая открытая заявка, для которой нашлась группа.
  const matching: MatchingStatus = {
    auto: false,
    lastRun: null,
    waiting: items.filter((x) => x.bucket !== 'done' && x.proposal && !x.proposal.saved).length,
    saved: items.filter((x) => x.bucket !== 'done' && x.proposal?.saved).length,
  };
  // В демо помощник подключён и включён; три заявки ещё ждут его разбора, а по заявке 8 он не всё понял и ждёт служителя.
  const fioOf = (id: number) => items.find((x) => x.id === id)?.fio ?? 'Без имени';
  const fresh = (id: number, place: string): AssistantReviewItem => ({
    requestId: id, fio: fioOf(id), state: 'new', missing: ['район'], filled: [], questions: [], note: null, place, age: null, schedule: null,
  });
  const assistant: AssistantStatus = {
    available: true,
    enabled: true,
    pending: 3,
    review: [
      {
        requestId: 8, fio: fioOf(8), state: 'reviewed', missing: ['район', 'время'], filled: [],
        questions: ['Рядом с какой станцией метро вы живёте?', 'В какие дни недели и в какое время вам удобно приходить?'],
        note: 'В записи «где-то у Пионерской» станция названа неуверенно, а дней и времени нет совсем.',
        place: 'где-то у Пионерской', age: '26–35', schedule: null,
      },
      fresh(14, 'за рекой'), fresh(17, 'у бабушки'), fresh(19, 'как получится'),
    ],
  };
  return { generatedAt: GENERATED_AT, matching, assistant, items, counters, others: buildOthers() };
}

export function buildToday(): TodayView {
  const { items, counters } = buildRequests();
  const open = items.filter((i) => i.bucket !== 'done');

  // Особая строка и особая колонка: заявки без района / без возраста. Групп для них не подбирают,
  // поэтому в таких клетках только спрос (см. контракт, MatrixRow).
  const ageColumns = [...AGE_COLUMNS, UNKNOWN_AGE];
  const matrix: MatrixRow[] = [...DISTRICTS, UNKNOWN_DISTRICT].map((district) => ({
    district,
    // Места района без двойного счёта: каждая принимающая группа один раз.
    supplyTotal: RAW_GROUPS.filter((g) => g.district === district && accepting(g) && freeOf(g) > 0).reduce((s, g) => s + freeOf(g), 0),
    cells: ageColumns.map((age) => {
      const requestIds = open
        .filter((r) => (r.district ?? UNKNOWN_DISTRICT) === district && (ageKey(r.ageLabel) ?? UNKNOWN_AGE) === age)
        .map((r) => r.id);
      const known = district !== UNKNOWN_DISTRICT && age !== UNKNOWN_AGE;
      const groups = known
        ? RAW_GROUPS.filter((g) => g.district === district && accepting(g) && freeOf(g) > 0 && g.ages.includes(age))
        : [];
      const demand = requestIds.length;
      const supply = groups.reduce((s, g) => s + freeOf(g), 0);
      const net = supply - demand;
      const level: CellLevel =
        demand > 0 && supply === 0 ? 'crit' : net < 0 ? 'warn' : supply === 0 && demand === 0 ? 'zero' : 'ok';
      return { age, demand, supply, net, level, requestIds, groupIds: groups.map((g) => g.id) };
    }),
  }));

  const noGroup = open.filter((r) => r.noPlan?.code === 'nogroup' && r.district);
  const byDistrict = new Map<string, RequestItem[]>();
  for (const r of noGroup) byDistrict.set(r.district!, [...(byDistrict.get(r.district!) ?? []), r]);
  const clusters: Cluster[] = [];
  const inCluster = new Set<number>();
  for (const [district, list] of byDistrict) {
    if (list.length < 2) continue;
    list.forEach((r) => inCluster.add(r.id));
    const dayCount = new Map<string, number>();
    list.forEach((r) => r.days.forEach((d) => dayCount.set(d, (dayCount.get(d) ?? 0) + 1)));
    clusters.push({
      district,
      requestIds: list.map((r) => r.id),
      firstNames: list.map((r) => r.fio.split(' ')[0] ?? r.fio),
      ages: [...new Set(list.map((r) => ageKey(r.ageLabel) ?? r.ageLabel ?? ''))].filter(Boolean).sort(),
      days: [...dayCount.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]).slice(0, 2),
    });
  }
  const singles: Single[] = items
    .filter((r) => r.bucket === 'human' && !inCluster.has(r.id))
    .map((r) => ({
      requestId: r.id,
      fio: r.fio,
      place: r.place,
      reason: r.noPlan?.reason ?? 'Уверенного варианта нет',
    }));

  return {
    generatedAt: GENERATED_AT,
    counters,
    assigned: counters.ready + counters.callback + counters.done,
    total: items.length,
    requestsAll: items.length + buildOthers().length,
    requestsDone: counters.done + buildOthers().filter((o) => o.state === 'done').length,
    approvedToday: 2,
    ageColumns,
    matrix,
    clusters,
    singles,
  };
}

/** Подпись возраста из заявки приводим к столбцу матрицы: «35-45 лет» → «36–45». */
function ageKey(label: string | null): string | null {
  if (!label) return null;
  const raw = RAW_REQUESTS.find((r) => r.ageLabel === label);
  return raw ? raw.age : AGE_COLUMNS.includes(label) ? label : null;
}

function healthOf(g: RawGroup): { score: number; items: HealthItem[] } {
  const items: HealthItem[] = [
    { ok: !!g.leader, label: 'Ведущий указан', points: 10 },
    { ok: !!g.phone, label: 'Телефон ведущего', points: 15 },
    { ok: !!(g.day && g.slot), label: 'День и время', points: 20 },
    { ok: !!g.street, label: 'Улица для подбора рядом', points: 15 },
    {
      ok: g.verifiedDaysAgo != null && g.verifiedDaysAgo <= 30,
      label:
        'Подтверждена ведущим за 30 дней' +
        (g.verifiedDaysAgo != null && g.verifiedDaysAgo > 30 ? ` (было ${g.verifiedDaysAgo} дн. назад)` : ''),
      points: 30,
    },
    { ok: g.capacity != null, label: 'Вместимость указана', points: 10 },
  ];
  return { score: items.reduce((a, i) => a + (i.ok ? i.points : 0), 0), items };
}

/** Человек справочника по ключу: имя и телефон в составе читаются отсюда, а не хранятся копией. */
function rawPersonByKey(key: string): { fio: string; phone: string | null } | undefined {
  if (key.startsWith('r')) {
    const raw = RAW_REQUESTS.find((x) => `r${x.id}` === key);
    return raw ? { fio: raw.fio, phone: raw.phone } : undefined;
  }
  return RAW_EXTRA_PEOPLE.find((x) => x.key === key);
}

/** Состав каждой группы: сначала направленные через сервис (закрытые заявки), потом внесённые вручную. */
function membersByGroup(): Map<number, GroupMember[]> {
  const base = new Map<number, Omit<GroupMember, 'alsoIn'>[]>();
  const push = (groupId: number, m: Omit<GroupMember, 'alsoIn'>) => base.set(groupId, [...(base.get(groupId) ?? []), m]);
  for (const r of RAW_REQUESTS) {
    if (r.finalGroupId === null || r.status !== 'Исполнена') continue;
    const approved = r.log.find((l) => l.text.startsWith('Утверждена'));
    push(r.finalGroupId, { kind: 'placed', personKey: `r${r.id}`, id: r.id, fio: r.fio, phone: r.phone, date: approved?.at ?? null, note: null, strange: demoStrangeOf(r.phone, `r${r.id}`) });
  }
  for (const m of RAW_MANUAL_MEMBERS) {
    const person = rawPersonByKey(m.personKey);
    if (!person) continue;
    push(m.groupId, { kind: 'manual', personKey: m.personKey, id: m.id, fio: person.fio, phone: person.phone, date: m.date, note: m.note, strange: demoStrangeOf(person.phone, m.personKey) });
  }
  const codeOf = new Map(RAW_GROUPS.map((g) => [g.id, groupBrief(g).code]));
  const out = new Map<number, GroupMember[]>();
  for (const [groupId, list] of base) {
    out.set(
      groupId,
      list.map((m) => ({
        ...m,
        alsoIn: [...base.entries()]
          .filter(([otherId, others]) => otherId !== groupId && others.some((o) => o.personKey === m.personKey))
          .map(([otherId]) => codeOf.get(otherId) ?? '')
          .filter(Boolean),
      })),
    );
  }
  return out;
}

export function buildGroups(): GroupsView {
  const plan = buildPlan();
  const requests = buildRequests().items;
  const members = membersByGroup();
  const items: GroupItem[] = RAW_GROUPS.map((g) => ({
    ...groupBrief(g),
    members: members.get(g.id) ?? [],
    coLeader: g.coLeader,
    phone: g.phone,
    coLeaderPhone: g.coLeader ? '+7 921 000-11-44' : null,
    address: g.street,
    ageText: g.ages.join(', '),
    ages: g.ages,
    // В фикстуре дни записаны строкой, как в базе: «Вт» или «Вт, Чт».
    days: (g.day ?? '').split(', ').filter(Boolean) as GroupDay[],
    slot: g.slot,
    status: g.status,
    acceptsNew: g.acceptsNew,
    openToNew: g.acceptsNew ? 'ДА' : 'НЕТ',
    capacityOwn: g.capacity,
    training: null,
    checked: g.verifiedDaysAgo !== null,
    campaignRegistered: g.campaignRegistered,
    campaignOnly: g.campaignOnly,
    doNotRefer: g.doNotRefer,
    chamber: g.chamber,
    contactsHidden: false,
    composition: g.composition,
    coordinator: g.coordinator,
    verifiedDaysAgo: g.verifiedDaysAgo,
    openedOn: g.isNew ? '2026-08-20' : null,
    comment: g.comment,
    health: healthOf(g),
    addressGeo: g.street ? 'found' : null,
    coords: g.street ? demoCoords(g) : null,
    placedNew: 0,
    leaderKey: g.leaderKey,
    coLeaderKey: g.coLeaderKey,
    leaderAnswer: g.leaderKey ? { schedule: 'четверг, 19:30', address: 'ул. Шаврова, 11' } : null,
    plannedRequests: (plan.takenBy.get(g.id) ?? []).map((id) => {
      const req = requests.find((x) => x.id === id)!;
      return {
        id,
        fio: req.fio,
        ageLabel: req.ageLabel,
        place: req.place,
        confidence: req.proposal?.main.confidence ?? 0,
      };
    }),
  }));
  return { generatedAt: GENERATED_AT, items };
}

export function buildPeople(): PeopleView {
  const requests = buildRequests();
  // В каких группах состоит человек: обратная сторона составов, коды в порядке групп.
  const byGroup = membersByGroup();
  const groupsOf = (key: string): string[] =>
    RAW_GROUPS.filter((g) => (byGroup.get(g.id) ?? []).some((m) => m.personKey === key)).map((g) => groupBrief(g).code);
  // Где человек ведущий или соведущий — как отдаёт сервер (`PersonItem.leads`).
  const leadsOf = (key: string): PersonItem['leads'] =>
    RAW_GROUPS.flatMap((g) => [
      ...(g.leaderKey === key ? [{ groupId: g.id, code: groupBrief(g).code, role: 'leader' as const }] : []),
      ...(g.coLeaderKey === key ? [{ groupId: g.id, code: groupBrief(g).code, role: 'coLeader' as const }] : []),
    ]);
  const fromRequests: PersonItem[] = RAW_REQUESTS.map((raw) => {
    const item = requests.items.find((x) => x.id === raw.id);
    return {
      strange: demoStrangeOf(raw.phone, `r${raw.id}`),
      gender: demoGenderOf(`r${raw.id}`, raw.fio),
      team: null,
      contactsHidden: false,
      key: `r${raw.id}`,
      personId: null,
      groups: groupsOf(`r${raw.id}`),
      leads: leadsOf(`r${raw.id}`),
      requests: [{ id: raw.id, kind: 'join' as const, label: 'Заявка в группу', state: raw.cancelled ? ('cancelled' as const) : item?.bucket === 'done' ? ('done' as const) : ('open' as const) }],
      fio: raw.fio,
      phone: raw.phone,
      ageLabel: raw.ageLabel || null,
      district: raw.district,
      place: raw.place,
      address: raw.street,
      schedule: null,
      hobby: null,
      profession: null,
      family: null,
      familyKind: null,
      relatives: [], relativeHints: [],
      note: raw.note ?? null,
      church: null,
      leaderName: null,
      preferredContact: null,
      addressGeo: raw.street ? 'found' : null,
      from: raw.source,
      // Заявка без участника (пришла из таблицы): карточки и QR регистрации у неё нет.
      userId: null,
      registrationNo: null,
      mdgLabel: raw.cancelled ? 'Отказался от групп' : item?.bucket === 'done' ? 'Уже в группе' : 'Хочет в группу',
      date: dateMinus(raw.waitingDays),
      requestId: raw.id,
      kitIssuedOn: null,
    };
  });
  const extras: PersonItem[] = RAW_EXTRA_PEOPLE.map((p) => ({ ...p, place: p.place ?? p.district, address: p.address ?? null, schedule: p.schedule ?? null, hobby: p.hobby ?? null, profession: p.profession ?? null, family: p.family ?? null, familyKind: null, relatives: [], relativeHints: [], note: p.note ?? null, church: p.church ?? null, leaderName: p.leaderName ?? null, preferredContact: p.preferredContact ?? null, addressGeo: p.address ? ('found' as const) : null, personId: p.personId ?? null, groups: groupsOf(p.key), leads: leadsOf(p.key), requests: [], requestId: null, kitIssuedOn: p.kitIssuedOn ?? null, strange: demoStrangeOf(p.phone, p.key), gender: demoGenderOf(p.key, p.fio), team: null, contactsHidden: false }));
  const coordinators = buildCoordinators().items;
  const team: PersonItem[] = demoTeam().map((t) => ({
    key: t.key, personId: t.personId, fio: t.name, phone: t.phone, ageLabel: null, district: null, place: null, address: null,
    schedule: null, hobby: null, profession: null, family: null, familyKind: null, relatives: [], relativeHints: [], note: null, church: null, leaderName: null, preferredContact: null,
    addressGeo: null, from: 'Команда', userId: null, registrationNo: null, mdgLabel: '—', date: null, requestId: null, kitIssuedOn: null,
    groups: groupsOf(t.key), leads: leadsOf(t.key), requests: [], strange: null, gender: demoGenderOf(t.key, t.name), contactsHidden: false,
    team: { coordinatorId: t.id, role: coordinators.find((c) => c.id === t.id)!.role },
  }));
  return { generatedAt: GENERATED_AT, items: [...fromRequests, ...extras, ...team] };
}

function dateMinus(days: number | null): string | null {
  if (days == null) return null;
  return new Date(Date.UTC(2026, 9, 9 - days)).toISOString().slice(0, 10);
}

/**
 * Команда демо: координаторы групп. Как на сервере (миграция 056), каждый — человек из «Людей»: своя карточка
 * («p101», «p102»…) с телефоном, по которой его открывают из «Координаторов».
 */
function demoTeam(): { id: number; name: string; key: string; personId: number; phone: string }[] {
  const names = [...new Set(RAW_GROUPS.map((g) => g.coordinator).filter((n): n is string => !!n))];
  return names.map((name, i) => ({ id: i + 1, name, key: `p${101 + i}`, personId: 101 + i, phone: `7999555${String(101 + i).padStart(4, '0')}` }));
}

export function buildCoordinators(): CoordinatorsView {
  const items: CoordinatorItem[] = demoTeam().map(({ id, name, key, phone }) => {
    const gs = RAW_GROUPS.filter((g) => g.coordinator === name);
    return {
      id,
      name,
      personKey: key,
      phone,
      role: (COORDINATOR_ROLES[name] ?? ['Координатор']).join(', '),
      roleIds: (COORDINATOR_ROLES[name] ?? ['Координатор']).map((role) => DEMO_TEAM_ROLES.find((r) => r.name === role)!.id),
      groups: gs.length,
      people: gs.reduce((a, g) => a + (g.people ?? 0), 0),
      verified30: gs.filter((g) => g.verifiedDaysAgo != null && g.verifiedDaysAgo <= 30).length,
    };
  });
  return { generatedAt: GENERATED_AT, items };
}
