import type { FamilyKind, GenderInfo, OtherItem, RequestItem, RequestTableFields, StrangeMark } from '@contracts';

/**
 * Минимум полей, которые нужны блоку «Работа с заявкой»: заявка из подбора и «другое обращение»
 * устроены по-разному, но звонят, передают, правят и закрывают их одинаково. Блок не знает ни про
 * предложения, ни про корзины: ему важно лишь, открыта ли запись, готова ли и аннулирована ли.
 */
export interface WorkSubject {
  /** request — идёт в подбор группы; other — всё остальное (возврат из закрытого говорит по-другому). */
  kind: 'request' | 'other';
  id: number;
  fio: string;
  phone: string | null;
  ageLabel: string | null;
  place: string | null;
  address: string | null;
  transport?: RequestItem['transport'];
  schedule: string | null;
  hobby: string | null;
  profession: string | null;
  family: string | null;
  /** Семейное положение вариантом — у человека записи (миграция 070). */
  familyKind: FamilyKind | null;
  /** Пол человека — для подписей вариантов; у «другого обращения» его нет. */
  gender?: GenderInfo;
  note: string | null;
  /** Поля из таблицы церкви, как записаны: для формы правки. */
  table: RequestTableFields;
  responsible: string | null;
  responsibleId?: number | null;
  callback: boolean;
  /** Метка «Странный человек» на человеке записи; null — нет. */
  strange: StrangeMark | null;
  /** open — в работе; done — обработана или утверждена; cancelled — аннулирована. */
  state: 'open' | 'done' | 'cancelled';
  /** Контакты скрыты сервером: заявка не своя (см. `RequestItem.contactsHidden`). */
  contactsHidden: boolean;
}

export function subjectOfRequest(r: RequestItem): WorkSubject {
  return {
    kind: 'request',
    id: r.id,
    contactsHidden: r.contactsHidden,
    fio: r.fio,
    phone: r.phone,
    ageLabel: r.ageLabel,
    place: r.place,
    address: r.streetInfo.text,
    schedule: r.scheduleInfo.text,
    hobby: r.hobby,
    profession: r.profession,
    family: r.family,
    familyKind: r.familyKind,
    transport: r.transport,
    gender: r.gender,
    note: r.note,
    table: r.table,
    responsible: r.responsible,
    responsibleId: r.responsibleId,
    callback: r.callback,
    strange: r.strange,
    state: r.bucket === 'done' ? 'done' : r.bucket === 'cancelled' ? 'cancelled' : 'open',
  };
}

export function subjectOfOther(o: OtherItem): WorkSubject {
  return {
    kind: 'other',
    id: o.id,
    contactsHidden: o.contactsHidden,
    fio: o.fio,
    phone: o.phone,
    ageLabel: o.ageLabel,
    place: o.place,
    address: o.address,
    schedule: o.schedule,
    hobby: o.hobby,
    profession: o.profession,
    family: o.family,
    familyKind: o.familyKind,
    transport: o.transport,
    note: o.note,
    table: o.table,
    responsible: o.responsible,
    responsibleId: o.responsibleId,
    callback: o.callback,
    strange: o.strange,
    state: o.state,
  };
}
