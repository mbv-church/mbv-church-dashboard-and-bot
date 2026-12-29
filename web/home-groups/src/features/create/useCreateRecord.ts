import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { CreateRecordBody, CreateRecordOk, CreateRegistrationOk, IdentityReview, IntakeCampaign } from '@contracts';
import { ApiError, apiPost } from '../../shared/api/client';
import { queryKeys } from '../../shared/api/queries';
import { ru } from '../../shared/i18n/ru';
import { FORM_META_KEY } from './useFormMeta';

export type CreatePath = 'requests/create' | 'groups/create' | 'people/create' | 'coordinators/create';

/** `registrationNo` приходит только от регистрации участника: у заявки и группы номера регистрации нет. */
export type CreateResult = { ok: true; id: number; registrationNo?: number; eventRegistration?: boolean; campaign?: IntakeCampaign } | { ok: false; message: string; review?: IdentityReview };

/**
 * Текст ошибки для человека. Отказ проверки (`bad_request`) сервер пишет по-русски и именно для
 * людей, поэтому показываем его как есть; остальное объясняем сами, не пересказывая служебные тексты.
 */
export function createErrorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    // Отказы проверки, «уже есть» и «не найдено» сервер пишет по-русски для людей: показываем как есть.
    if ((e.code === 'bad_request' || e.code === 'conflict' || e.code === 'not_found') && e.message) return e.message;
    if (e.code === 'forbidden' || e.status === 403) return ru.create.errors.forbidden;
    if (e.status === 0) return ru.create.errors.network;
  }
  return ru.create.errors.other;
}

/**
 * Отправка формы создания. Запрос не идемпотентен (два нажатия — две заявки), поэтому повторную
 * отправку, пока первая не закончилась, отсекает флажок в ref: состояние `busy` обновляется после
 * отрисовки, и два быстрых события успели бы проскочить оба.
 * После успеха списки, в которые попадёт новая запись, перечитываются в фоне: окно закрывается
 * сразу, а не ждёт пять ответов. Регистрация участника тоже перечитывает заявки и «Сегодня»:
 * ответ «хочет в группу» сервер превращает в заявку сам.
 */
export function useCreateRecord(path: CreatePath) {
  const client = useQueryClient();
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);

  /** null — отправка уже идёт, это повторное нажатие. */
  const submit = async (fields: Record<string, string>): Promise<CreateResult | null> => {
    if (inFlight.current) return null;
    inFlight.current = true;
    setBusy(true);
    try {
      const body: CreateRecordBody = { fields };
      const res = await apiPost<CreateRecordOk | CreateRegistrationOk>(path, body);
      // Справочники форм тоже: в них имена координаторов, и новый должен появиться в выборе при следующем открытии формы.
      for (const key of [queryKeys.requests, queryKeys.today, queryKeys.groups, queryKeys.people, queryKeys.coordinators, FORM_META_KEY]) {
        void client.invalidateQueries({ queryKey: key });
      }
      return { ...res };
    } catch (e) {
      if (path === 'people/create' && e instanceof ApiError && e.code === 'conflict' && !e.identityReview) {
        await client.invalidateQueries({ queryKey: FORM_META_KEY });
      }
      return { ok: false, message: createErrorMessage(e), review: e instanceof ApiError ? e.identityReview : undefined };
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return { submit, busy };
}
