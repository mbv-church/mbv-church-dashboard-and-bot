import { responsibleKey, type Responsible } from './responsible';
import type { BotNotice, Candidate, GroupBrief, GroupItem, Proposal, RequestItem } from '@contracts';
import type { BucketFilter } from '../../entities/buckets';
import { phoneDigits } from '../../entities/format';
import { isStrangeHold } from '../../entities/strange';
import { RESP_ALL, RESP_MINE, RESP_NOBODY } from '../../shared/nav/params';

/**
 * Поиск по заявкам: ФИО, место, ответственного и комментарий ищем без учёта регистра; телефон — по цифрам, чтобы
 * «9114» находил «+7 (911) 4…» в любой записи номера. Цифры сравниваем, только если в запросе их хотя бы три: иначе
 * «1» нашёл бы половину очереди.
 * Запрос делим на слова, и каждое должно найтись в поле, но в любом порядке: ФИО в базе записаны то «Имя Фамилия»,
 * то «Фамилия Имя Отчество», и «Иванова Мария» не находила «Мария Иванова». «ё» равна «е» — пишут по-разному.
 * ФИО с местом склеены (как было: «Орлов Беговая» находит), а ответственный и комментарий проверяются отдельно:
 * запрос из нескольких слов не должен находить заявку «на стыке» чужих полей.
 */
export type Searchable = Pick<RequestItem, 'fio' | 'place' | 'responsible' | 'note' | 'phone'>;

/** Текст для сравнения: нижний регистр, «ё» как «е». */
export const foldText = (s: string | null | undefined): string => (s ?? '').toLowerCase().replace(/ё/g, 'е');

/** Все слова запроса есть в тексте (каждое — подстрокой, порядок не важен). */
export function hasAllWords(text: string | null | undefined, query: string): boolean {
  const words = foldText(query).split(/\s+/).filter(Boolean);
  const hay = foldText(text);
  return words.length > 0 && words.every((w) => hay.includes(w));
}

export function matchesSearch(r: Searchable, query: string): boolean {
  if (!query.trim()) return true;
  if (hasAllWords(`${r.fio} ${r.place ?? ''}`, query)) return true;
  if (hasAllWords(r.responsible, query) || hasAllWords(r.note, query)) return true;
  const digits = phoneDigits(query);
  return digits.length >= 3 && phoneDigits(r.phone).includes(digits);
}

export function searchRequests(items: readonly RequestItem[], query: string): RequestItem[] {
  return items.filter((r) => matchesSearch(r, query));
}

/**
 * Отбор «В работе у»: '' или RESP_ALL — все, RESP_NOBODY — заявки без ответственного, RESP_MINE — свои (`myName`)
 * и без ответственного, иначе имя целиком.
 * Применяется вместе с поиском до счётчиков чипов, поэтому числа на чипах и очередь обзвона
 * (с соседними заявками в карточке) видят один и тот же список.
 */
export function filterByResponsible<T extends Responsible>(items: readonly T[], who: string, myName?: string | null): T[] {
  if (!who || who === RESP_ALL) return [...items];
  if (who === RESP_NOBODY) return items.filter((r) => !r.responsible?.trim());
  // Без имени (общий вход) «мои» не к чему привязать — показываем всё, а не пустой список.
  if (who === RESP_MINE) return myName ? items.filter((r) => !r.responsible?.trim() || responsibleKey(r.responsible, r.responsibleId) === myName) : [...items];
  const key = (r: T) => responsibleKey(r.responsible, r.responsibleId);
  if (/^(coord|legacy):/.test(who)) return items.filter(r => key(r) === who);
  // Совместимость со старыми ссылками по ФИО, только если назначение однозначно.
  const matches = items.filter(r => r.responsible?.trim() === who);
  return new Set(matches.map(key)).size <= 1 ? matches : [];
}

/** Имена для списка «В работе у»: без пустых и повторов, по алфавиту. */
export function responsibleNames(items: readonly Pick<RequestItem, 'responsible'>[]): string[] {
  const names = new Set<string>();
  for (const r of items) {
    const name = r.responsible?.trim();
    if (name) names.add(name);
  }
  return [...names].sort((a, b) => a.localeCompare(b, 'ru'));
}

export interface BucketCounts {
  all: number;
  /** «К обзвону»: готовые к утверждению и те, кому надо перезвонить. */
  queue: number;
  ready: number;
  callback: number;
  human: number;
  done: number;
  /** «Странные»: с меткой «Странный человек», из любой корзины. */
  strange: number;
}

/** Счётчики на чипах считаются по найденному, а не по всему: так видно, сколько попало в поиск. */
export function countBuckets(items: readonly RequestItem[]): BucketCounts {
  const c: BucketCounts = { all: 0, queue: 0, ready: 0, callback: 0, human: 0, done: 0, strange: 0 };
  for (const r of items) {
    if (r.bucket === 'cancelled') continue;
    c.all++;
    c[r.bucket]++;
    if (r.bucket === 'ready' || r.bucket === 'callback') c.queue++;
    if (r.strange) c.strange++;
  }
  return c;
}

/**
 * Отбор по чипу. «К обзвону» — ready и callback вместе, сначала callback: тем, кто просил
 * перезвонить, звонят раньше. Внутри группы порядок сохраняется как пришёл с сервера.
 */
export function filterByBucket(items: readonly RequestItem[], bucket: BucketFilter): RequestItem[] {
  const open = items.filter((r) => r.bucket !== 'cancelled');
  if (bucket === 'all') return open;
  if (bucket === 'open') return open.filter((r) => r.bucket !== 'done');
  if (bucket === 'strange') return open.filter((r) => r.strange !== null);
  if (bucket === 'queue') {
    return [...open.filter((r) => r.bucket === 'callback'), ...open.filter((r) => r.bucket === 'ready')];
  }
  return open.filter((r) => r.bucket === bucket);
}

/** Сколько параметров подбора известно у человека (из четырёх). */
export function knownParams(r: RequestItem): number {
  return r.dataFill.filter(Boolean).length;
}

/**
 * Как система поняла удобное время: «Пн, Ср · вечер». Берём разобранные поля заявки (`days`, `slot`),
 * а не слова человека: именно по ним считается подбор. null — разобрать не удалось.
 */
export function understoodTime(r: Pick<RequestItem, 'days' | 'slot'>): string | null {
  const days = r.days.join(', ');
  if (!days && !r.slot) return null;
  return [days || 'любой день', r.slot ?? ''].filter(Boolean).join(' · ');
}

/** Запись журнала «Заявка создана…»: только её можно раскрыть и сверить с анкетой. */
export const isCreationEntry = (text: string): boolean => /^Заявка (создана|перенесена)/.test(text);

/** Почему в группу сейчас нельзя утвердить; null — можно. Решает расчёт на клиенте только для подсказки: окончательно проверяет сервер. */
export type UnavailableReason = 'doNotRefer' | 'closed' | 'noSeats';

export function unavailableReason(
  brief: Pick<GroupBrief, 'free'>,
  full?: Pick<GroupItem, 'doNotRefer' | 'acceptsNew'>,
): UnavailableReason | null {
  if (full?.doNotRefer) return 'doNotRefer';
  if (full && !full.acceptsNew) return 'closed';
  if (brief.free <= 0) return 'noSeats';
  return null;
}

/**
 * Предложение группы, которое можно показывать. Заявку с меткой «Странный человек» сервер из подбора исключает
 * (`noPlan.code === 'strange'`) и предложения у неё не присылает; если бы устаревший ответ или кэш его всё же
 * принесли, обычную группу такому человеку предлагать нельзя: показываем только причину, а группу ищут вручную.
 */
export const proposalOf = (r: Pick<RequestItem, 'proposal' | 'noPlan'>): Proposal | null => (isStrangeHold(r) ? null : r.proposal);

/**
 * Утвердить можно только заявку, у которой есть ответственный («В работе у»): дальше человека ведёт он. Тот же запрет
 * стоит на сервере (`no_responsible`); здесь — чтобы кнопка была неактивной сразу, с подсказкой, а не ошибкой после нажатия.
 */
export const needsResponsible = (r: Pick<RequestItem, 'responsible'>): boolean => !r.responsible?.trim();

/** Кандидат без оценки: группу выбрал координатор, а расчёт её не считал. Ноль совпадения тут не показываем. */
export const isUnscored = (c: Candidate): boolean => c.confidence === null && c.score === 0 && c.reasons.length === 0;

/** Сообщение в MAX требует внимания координатора: не дошло, писать некуда или ответили «нет». */
export const noticeNeedsAttention = (n: BotNotice): boolean =>
  n.status === 'failed' || n.status === 'no_chat' || n.answer === 'no_time' || n.answer === 'not_fit';
