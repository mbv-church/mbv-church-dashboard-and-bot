import { formatPhone } from '../core/phone.js';
import type { AuditRepo } from '../db/repos/audit.repo.js';
import type { KitRow, UsersRepo } from '../db/repos/users.repo.js';
import type { ActionError, KitFindOk, KitIssueOk, KitMatch, KitPerson, KitSearchOk, KitsIssuedView, KitsView } from './contracts.js';

import type { Pool } from 'pg';
import { EventKits, eventKitCampaign, type EventKitRow } from './events/kits.js';
import { EventError } from './events/programs.js';

type Failure = { ok: false; error: ActionError['error']; message: string };
const bad = (message: string): Failure => ({ ok: false, error: 'bad_request', message });
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Длиннее девяти цифр номеров регистрации не бывает: дальше — не номер, а мусор из чужого QR. */
const NO = '(\\d{1,9})';
const KIT_CODES: readonly RegExp[] = [
  // Карточка из Telegram: диплинк `https://t.me/<бот>?start=kit_1042` (см. `kitPayload` в core/qr.ts).
  new RegExp(`[?&]start=kit_${NO}(?:&|$)`),
  new RegExp(`^kit_${NO}$`),
  // Карточка из MAX и из ручной регистрации: диплинков там нет, в QR только «Регистрация №1042».
  new RegExp(`^Регистрация\\s*№\\s*${NO}$`, 'i'),
  // Номер, введённый руками с подписи карточки.
  new RegExp(`^№?\\s*${NO}$`),
];

/**
 * Номер регистрации из того, что прочитал сканер, или null. Разбирает сервер, а не страница: так виды QR
 * (бот, MAX, ручная регистрация) знает одно место, а интерфейс шлёт текст как есть.
 */
export function parseKitCode(text: unknown): number | null {
  if (typeof text !== 'string') return null;
  const value = text.trim();
  for (const re of KIT_CODES) {
    const match = re.exec(value);
    if (match) {
      const no = Number(match[1]);
      return no > 0 ? no : null;
    }
  }
  return null;
}

/** Короче трёх букв запрос находит пол-списка: «Ан» — это и Анна, и Иванов. */
export const KIT_SEARCH_MIN = 3;
/** Сколько совпадений показывать: больше на экране телефона уже не просмотреть, проще уточнить. */
const KIT_SEARCH_LIMIT = 10;

/**
 * Слова запроса для поиска по ФИО: в нижнем регистре, «ё» как «е», без спецсимволов LIKE. Пустой список —
 * запрос слишком короткий (меньше трёх букв без пробелов).
 */
export function kitSearchWords(query: unknown): string[] {
  if (typeof query !== 'string') return [];
  const words = query.toLowerCase().replace(/ё/g, 'е').split(/\s+/).filter(Boolean)
    .map((w) => w.replace(/[\\%_]/g, (c) => `\\${c}`));
  return words.join('').replace(/\\/g, '').length >= KIT_SEARCH_MIN ? words : [];
}

const phoneTail = (phone: string | null): string | null => {
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : null;
};

/**
 * Кто выдал. Бот пишет id служителя в Telegram (цифры), интерфейс — логин входа. Цифры человеку ничего
 * не скажут, поэтому показываем просто «бот».
 */
const issuedByLabel = (by: string | null): string | null => (by === null ? null : /^\d+$/.test(by) ? 'бот' : by);

function toPerson(row: KitRow | EventKitRow): KitPerson {
  const phone = row.phone?.trim() ? formatPhone(row.phone.trim()) : '';
  return {
    userId: row.id,
    ...('campaign_id' in row
      ? { campaignId: row.campaign_id, issuanceOpen: row.issuance_open }
      : { campaignId: 'legacy', issuanceOpen: false }),
    ...(eventKitCampaign(row) ? { campaign: eventKitCampaign(row) } : {}),
    registrationNo: row.registration_no,
    fio: row.full_name?.trim() || 'Без имени',
    phone: phone || null,
    issuedAt: row.kit_issued_at ? new Date(row.kit_issued_at).toISOString() : null,
    issuedBy: row.kit_issued_at ? issuedByLabel(row.kit_issued_by) : null,
  };
}

/** Сколько последних выдач показывать: хватает, чтобы заметить и отменить ошибку, но список не разрастается. */
const RECENT = 15;

/**
 * Стойка и бот используют один журнал выдач по номерам регистрации кампании.
 * Исторические записи прежней системы доступны для сверки.
 */
export function createKits(deps: {
  users: Pick<UsersRepo, 'kitByRegistrationNo' | 'kitById' | 'unmarkKitIssued' | 'kitStats' | 'recentKits' | 'searchKits' | 'issuedKits'>;
  audit: Pick<AuditRepo, 'write'>;
  timeZone: string;
  db?: Pool;
}) {
  const events = deps.db ? new EventKits(deps.db) : null;
  const campaigns = async () => {
    const rows = await events?.campaigns() ?? [];
    if (!rows.length || await events?.hasUnimportedRegistrations()) {
      rows.push({ id: 'legacy', label: 'Исторический учёт' });
    }
    return rows;
  };
  const selected = async (id: unknown) => typeof id === 'string' ? id : (await campaigns())[0]!.id;
  const userIdOf = (body: unknown): number | null => {
    const id = isRecord(body) ? body['userId'] : undefined;
    return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null;
  };

  const change = async (body: unknown, actor: string, issue: boolean): Promise<KitIssueOk | Failure | null> => {
    if (!events || !isRecord(body) || body.registrationNo === undefined) return null;
    const id = userIdOf(body);
    const no = body.registrationNo;
    if (id === null || typeof no !== 'number' || !Number.isSafeInteger(no) || no <= 0) return bad('Укажите номер регистрации.');
    try {
      const result = await events.set(no, id, actor, issue);
      return result ? { ok: true, changed: result.changed, person: toPerson(result.row) }
        : { ok: false, error: 'not_found', message: 'Регистрация не найдена.' };
    } catch (error) {
      if (!(error instanceof EventError)) throw error;
      return bad(error.message);
    }
  };

  return {
    async view(id?: string): Promise<KitsView> {
      const available = await campaigns();
      const campaignId = id ?? available[0]!.id;
      const [stats, recent] = campaignId === 'legacy'
        ? await Promise.all([deps.users.kitStats(deps.timeZone), deps.users.recentKits(RECENT)])
        : await Promise.all([events?.stats(deps.timeZone, campaignId), events?.issued(campaignId, RECENT)]);
      return {
        campaignId, campaigns: available,
        generatedAt: new Date().toISOString(),
        registered: stats?.registered ?? 0,
        issued: stats?.issued ?? 0,
        issuedToday: stats?.issued_today ?? 0,
        recent: (recent ?? []).map(toPerson),
      };
    },

    async issued(campaign = 'legacy'): Promise<KitsIssuedView> {
      const found = campaign === 'legacy' ? await deps.users.issuedKits() : await events?.issued(campaign) ?? [];
      return { generatedAt: new Date().toISOString(), items: found.map(toPerson) };
    },

    async find(body: unknown): Promise<KitFindOk | Failure> {
      const code = isRecord(body) ? body['code'] : undefined;
      const no = parseKitCode(code);
      if (no === null) return bad('Это не QR регистрации. Наведите камеру на карточку участника или введите номер.');
      const row = await events?.find(no) ?? await deps.users.kitByRegistrationNo(no);
      if (!row) return { ok: false, error: 'not_found', message: `Регистрации №${no} нет.` };
      return { ok: true, person: toPerson(row) };
    },

    /** Поиск по ФИО, когда QR нет под рукой. Ничего не меняет и в журнал не пишется. */
    async search(body: unknown): Promise<KitSearchOk | Failure> {
      const words = kitSearchWords(isRecord(body) ? body['query'] : undefined);
      if (words.length === 0) return bad(`Введите хотя бы ${KIT_SEARCH_MIN} буквы имени или фамилии.`);
      // На одну строку больше лимита: так видно, что совпадений больше, без отдельного подсчёта.
      const campaign = await selected(isRecord(body) ? body.campaignId : undefined);
      const rows = campaign === 'legacy' ? await deps.users.searchKits(words, KIT_SEARCH_LIMIT + 1)
        : await events?.search(words, KIT_SEARCH_LIMIT + 1, campaign) ?? [];
      const items: KitMatch[] = rows.slice(0, KIT_SEARCH_LIMIT).map((row) => ({
        userId: row.id,
        ...(eventKitCampaign(row) ? { campaign: eventKitCampaign(row) } : {}),
        registrationNo: row.registration_no,
        fio: row.full_name?.trim() || 'Без имени',
        phoneTail: phoneTail(row.phone),
        issuedAt: row.kit_issued_at ? new Date(row.kit_issued_at).toISOString() : null,
      }));
      return { ok: true, items, more: rows.length > KIT_SEARCH_LIMIT };
    },

    async issue(body: unknown, actor: string): Promise<KitIssueOk | Failure> {
      const event = await change(body, actor, true);
      if (event) return event;
      const id = userIdOf(body);
      if (id === null) return bad('Не указан участник.');
      const before = await deps.users.kitById(id);
      if (!before) return { ok: false, error: 'not_found', message: 'Регистрация не найдена.' };
      return bad('Выдача по исторической регистрации закрыта. Укажите номер регистрации текущей кампании.');
    },

    async undo(body: unknown, actor: string): Promise<KitIssueOk | Failure> {
      const event = await change(body, actor, false);
      if (event) return event;
      const id = userIdOf(body);
      if (id === null) return bad('Не указан участник.');
      const before = await deps.users.kitById(id);
      if (!before) return { ok: false, error: 'not_found', message: 'Регистрация не найдена.' };
      // После импорта исправляем отметку только в журнале выдач конкретной кампании.
      if (events && await events.find(before.registration_no)) return bad('Укажите номер регистрации кампании.');
      const changed = await deps.users.unmarkKitIssued(id);
      if (changed) await deps.audit.write(actor, 'kit.undo', 'user', id, { registrationNo: before.registration_no });
      const after = await deps.users.kitById(id);
      return { ok: true, person: toPerson(after ?? before), changed };
    },
  };
}

export type Kits = ReturnType<typeof createKits>;
