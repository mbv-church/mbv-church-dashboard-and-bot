import { assignmentChoices } from '../requests/responsible';
import type { CoordinatorItem, FormMeta, GroupItem } from '@contracts';
import { formatPhone } from '../../entities/format';
import { ru } from '../../shared/i18n/ru';
import { optionsWithPicked } from '../../shared/multiValue';

const m = ru.manage;

/** Описание одного поля формы правки. Имена совпадают с полями `UpdateBody` на сервере. */
export interface EditField {
  name: string;
  label: string;
  /**
   * multi — несколько галочек, значение одной строкой через запятую (см. `toggleInList`).
   * person — человек из «Людей» поиском по ФИО или телефону; значение — его ключ («u12», «p7»), пустое — не выбран.
   */
  kind: 'text' | 'select' | 'textarea' | 'date' | 'checkbox' | 'multi' | 'person' | 'ageRange';
  /** Пустое значение недопустимо: сервер всё равно отказал бы, поэтому «Сохранить» не включается. */
  required?: boolean;
  /** Для select и multi. */
  options?: string[];
  /** Для select: подпись пустого пункта вместо «не выбрано» (у семейного положения — «не указано»). */
  emptyLabel?: string;
  /** Подписи пунктов select, когда значение — номер записи (роль из справочника), а не сама подпись. */
  labels?: Record<string, string>;
  /** Пояснение под полем. */
  hint?: string;
  placeholder?: string;
  inputMode?: 'numeric' | 'tel';
  /** Для date: самая поздняя допустимая дата («2026-10-11»), например «не из будущего». */
  max?: string;
  /** На всю ширину окна, а не в половину. */
  wide?: boolean;
  /** Для person: поле второй позиции — человека оттуда здесь не выбрать (сервер всё равно отказал бы). */
  other?: string;
  /** Для person: можно ли отвязать (соведущего — да; ведущего только меняют, без него группы не бывает). */
  allowUnlink?: boolean;
  /** Для person: имя, записанное в группе текстом, пока человек не выбран (группа из таблицы церкви). */
  legacyName?: string | null;
  /** Поле только формы: на сервер не уходит, а меняет другие поля через `onSet` (галочка «Онлайн-группа» → район). */
  virtual?: boolean;
  /** Что ещё поменять в форме вместе с этим полем. */
  onSet?: (value: string) => Record<string, string>;
  /** Скрыть поле при таких значениях формы (у онлайн-группы — адрес, район и метро). */
  hiddenWhen?: (values: Record<string, string>) => boolean;
}

export interface EditSpec {
  fields: EditField[];
  roster?: GroupItem['members'];
  /** Для форм, которым вместе с изменёнными полями нужны исходные значения для проверки конфликта. */
  buildBody?: (changes: Record<string, string>) => object;
  /** Значения при открытии формы. У флажка — '1' (отмечен) или ''. */
  initial: Record<string, string>;
  /** Пояснение под полями. */
  note?: string;
}

/**
 * Что отправить на сервер: ТОЛЬКО изменённые поля. Сервер берёт непосланное из базы, поэтому
 * незатронутое поле нельзя слать даже «как было»: закрытые поля (адрес, телефоны) формы не видела,
 * а чужую правку, пришедшую между открытием формы и «Сохранить», мы бы затёрли своими старыми значениями.
 * Очищенное необязательное поле уходит пустой строкой (так сервер его очищает); флажок — '1' или '0'.
 */
export function changedFields(spec: EditSpec, values: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of spec.fields) {
    if (f.virtual) continue;
    const now = (values[f.name] ?? '').trim();
    const was = (spec.initial[f.name] ?? '').trim();
    if (now === was) continue;
    out[f.name] = f.kind === 'checkbox' ? (now ? '1' : '0') : now;
  }
  return out;
}

/** Обязательные поля, которые человек опустошил. Поле, пустое с самого начала, не считается: его вины нет. */
export function blankRequired(spec: EditSpec, values: Record<string, string>): string[] {
  return spec.fields
    .filter((f) => f.required && (values[f.name] ?? '').trim() === '' && (spec.initial[f.name] ?? '').trim() !== '')
    .map((f) => f.name);
}

/** Значение, которого нет в справочнике (устаревшее или из таблицы), остаётся выбираемым: иначе форма его теряла бы. */
const withCurrent = (list: readonly string[], current: string | null): string[] =>
  current && !list.includes(current) ? [current, ...list] : [...list];

function feedbackNow(days: number | null): string {
  if (days === null) return m.group.feedbackNever;
  if (days === 0) return m.group.feedbackToday;
  return m.group.feedbackAgo(days);
}

/** Сегодня по местному времени служителя («2026-10-11»): `toISOString` в плюсовом поясе утром дал бы вчерашний день. */
export function todayIso(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/**
 * Форма правки группы. Сервер не отдаёт интерфейсу «время» и «дату обратной связи» в чистом виде
 * (только собранное «Вт, Чт — 19:00» и «дней назад»), поэтому эти поля пустые и отправляются, только если
 * их вписали; под ними подсказка с текущим значением.
 *
 * Отдельных полей «телефон ведущего» и «телефон соведущего» нет: ведущего и соведущего выбирают из «Людей», и номер
 * берётся из карточки человека — правят его там, в одном месте, а не в каждой группе. Записанный в группе номер
 * (из таблицы церкви) остаётся запасным, пока человек не выбран.
 */
export function groupEditSpec(g: GroupItem, meta: FormMeta): EditSpec {
  const spec = groupEditFields(g, meta);
  // Контактов сервер этому входу не прислал (чужая группа — телефоны, камерная — ещё и адрес): пустое поле адреса
  // выглядело бы как настоящее, а сохранённое затёрло бы его. Поэтому его в форме нет, а под полями сказано почему.
  if (!g.contactsHidden) return spec;
  if (!g.chamber) return { ...spec, note: m.group.phonesHiddenNote };
  return { ...spec, fields: spec.fields.filter((f) => !CHAMBER_FIELDS.has(f.name)), note: m.group.contactsHidden };
}

const CHAMBER_FIELDS: ReadonlySet<string> = new Set(['address']);

/** Онлайн-группа — район «Онлайн» (так её знает подбор); в форме это галочка, а не пункт списка районов. */
export const ONLINE = 'Онлайн';
const isOnline = (v: Record<string, string>): boolean => v['district'] === ONLINE;

/** Подсказка под выбором человека: откуда телефон, а без выбора — какой номер показывается сейчас. */
function personHint(key: string | null, phone: string | null): string {
  return key || !phone ? m.group.personHint : `${m.group.personHint} ${m.group.personHintUnlinked(formatPhone(phone))}`;
}

function groupEditFields(g: GroupItem, meta: FormMeta): EditSpec {
  const team = assignmentChoices(meta);
  const current = team.find(c => g.coordinatorId != null && c.id === g.coordinatorId)?.key ?? g.coordinator ?? '';
  const names = Object.fromEntries(team.map(c => [c.key,c.label]));
  const t = m.group.fields;
  const keep = m.group.keepHint;
  return {
    roster: g.members,
    fields: [
      // ФИО ведущего и соведущего текстом не правится: это люди из «Людей», имя и телефон — из их карточек.
      {
        name: 'leaderKey',
        label: t.leaderKey,
        kind: 'person',
        other: 'coLeaderKey',
        allowUnlink: false,
        legacyName: g.leaderKey ? null : g.leader,
        hint: personHint(g.leaderKey, g.phone),
      },
      {
        name: 'coLeaderKey',
        label: t.coLeaderKey,
        kind: 'person',
        other: 'leaderKey',
        legacyName: g.coLeaderKey ? null : g.coLeader,
        hint: personHint(g.coLeaderKey, g.coLeaderPhone),
      },
      // Онлайн — галочкой сверху: так видно сразу, и адрес, район и метро у такой группы прячутся.
      {
        name: 'online',
        label: m.group.online,
        kind: 'checkbox',
        wide: true,
        virtual: true,
        hint: m.group.onlineHint,
        // Сняли галочку — возвращаем район, какой был до «Онлайн»; у группы, что была онлайн с самого начала, — выбрать.
        onSet: (v) => ({ district: v ? ONLINE : g.district === ONLINE ? '' : g.district }),
      },
      // Адрес — главное место группы: по нему при сохранении сервер сам ставит район и метро (`locate.ts`).
      {
        name: 'address',
        label: t.address,
        kind: 'text',
        wide: true,
        hint: g.address ? m.group.addressHint : m.group.addressMissing,
        hiddenWhen: isOnline,
      },
      { name: 'direction', label: t.direction, kind: 'select', required: true, options: withCurrent(meta.groupDirections, g.direction) },
      { name: 'status', label: t.status, kind: 'select', required: true, options: withCurrent(meta.groupStatuses, g.status) },
      { name: 'people', label: t.people, kind: 'text', inputMode: 'numeric', placeholder: m.group.peoplePlaceholder },
      {
        name: 'capacity',
        label: t.capacity,
        kind: 'text',
        inputMode: 'numeric',
        placeholder: String(meta.defaultCapacity),
        hint: ru.create.capacityHint(meta.defaultCapacity),
      },
      // Дней встреч бывает несколько («Вт, Чт»), время у них одно — поле ниже.
      { name: 'day', label: t.day, kind: 'multi', wide: true, options: [...ru.create.days], hint: ru.create.groupDaysHint },
      {
        name: 'time',
        label: t.time,
        kind: 'text',
        placeholder: m.group.timePlaceholder,
        hint: `${m.group.now(g.whenText ?? m.group.notSpecified)} ${keep}`,
      },
      { name: 'composition', label: t.composition, kind: 'multi', wide: true, options: optionsWithPicked(meta.compositions, g.composition ?? '') },
      // Несмежные старые значения не меняем, пока координатор сам не выберет границы.
      { name: 'age', label: t.age, kind: 'ageRange', wide: true },
      { name: 'coordinator', label: t.coordinator, kind: 'select', options: withCurrent(team.map(c => c.key), current), labels: names },
      { name: 'feedbackAt', label: t.feedbackAt, kind: 'date', hint: `${feedbackNow(g.verifiedDaysAgo)} ${keep}` },
      { name: 'openedOn', label: t.openedOn, kind: 'date', hint: m.group.openedOnHint },
      { name: 'training', label: t.training, kind: 'text' },
      // Район не показывается: его ставит адрес при сохранении. Поле остаётся скрытым ради галочки «Онлайн» — она пишет
      // район «Онлайн» и снимает его (пустой район сервер ставит по адресу). Обязательным оно быть не может: его не видно.
      { name: 'district', label: t.district, kind: 'select', options: [], hiddenWhen: () => true },
      // Метро — внизу основных данных: обычно его ставит адрес, а руками правят, если определилось неверно или адреса пока нет.
      { name: 'metro', label: t.metro, kind: 'text', wide: true, hint: m.group.metroHint, hiddenWhen: isOnline },
      { name: 'comment', label: t.comment, kind: 'textarea', wide: true },
      {
        name: 'checked',
        label: t.checked,
        kind: 'checkbox',
        wide: true,
        // Включение «Данные проверены» — проверка прошла сегодня: подставляем текущий день в дату обратной связи.
        onSet: (v): Record<string, string> => (v ? { feedbackAt: todayIso() } : {}),
      },
      { name: 'campaignRegistered', label: t.campaignRegistered, kind: 'checkbox', wide: true },
      { name: 'campaignOnly', label: t.campaignOnly, kind: 'checkbox', wide: true },
      { name: 'doNotRefer', label: m.group.doNotRefer, kind: 'checkbox', wide: true, hint: m.group.doNotReferHint },
      { name: 'chamber', label: m.group.chamber, kind: 'checkbox', wide: true, hint: m.group.chamberHint },
    ],
    initial: {
      online: g.district === ONLINE ? '1' : '',
      district: g.district,
      metro: g.metro ?? '',
      direction: g.direction,
      status: g.status,
      people: g.people === null ? '' : String(g.people),
      capacity: g.capacityOwn === null ? '' : String(g.capacityOwn),
      day: g.days.join(', '),
      time: '',
      composition: g.composition ?? '',
      age: g.ageText ?? '',
      training: g.training ?? '',
      checked: g.checked ? '1' : '',
      campaignRegistered: g.campaignRegistered ? '1' : '',
      campaignOnly: g.campaignOnly ? '1' : '',
      coordinator: current,
      leaderKey: g.leaderKey ?? '',
      coLeaderKey: g.coLeaderKey ?? '',
      address: g.address ?? '',
      feedbackAt: '',
      openedOn: g.openedOn ?? '',
      comment: g.comment ?? '',
      doNotRefer: g.doNotRefer ? '1' : '',
      chamber: g.chamber ? '1' : '',
    },
  };
}

/** Роли — из справочника ролей галочками (их бывает несколько): уходят номерами через запятую (`roleIds`). */
export function coordinatorEditSpec(c: CoordinatorItem, meta: FormMeta): EditSpec {
  const t = m.coordinator.fields;
  const options = meta.teamRoles.map((r) => String(r.id));
  return {
    fields: [
      // Участник команды — человек из «Людей»: его меняют выбором, а ФИО правят в его карточке (имя следует за ней).
      { name: 'personKey', label: t.name, kind: 'person', required: true, wide: true, allowUnlink: false, legacyName: c.personKey ? null : c.name },
      {
        name: 'roleIds',
        label: t.role,
        kind: 'multi',
        required: true,
        wide: true,
        options,
        labels: Object.fromEntries(meta.teamRoles.map((r) => [String(r.id), r.name])),
        hint: ru.create.coordinatorRoleHint,
      },
    ],
    // В порядке списка, как их складывает `toggleInList`: иначе форма сочла бы неизменённые роли правкой.
    initial: { personKey: c.personKey ?? '', roleIds: options.filter((id) => c.roleIds.includes(Number(id))).join(', ') },
    note: m.coordinator.renameNote,
  };
}
