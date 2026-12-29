/**
 * Снимок для массового аннулирования. В обоих запросах r — строка requests.
 * Берём дату создания, даже если в импортированной заявке другая дата подачи.
 * При смене версии строки или появлении нового действия после просмотра заявку пропускаем.
 */
export interface CancelPreview {
  createdOn: string;
  returnedOn: string | null;
  version: string;
}

export const CANCEL_PREVIEW_SQL = `(
  SELECT json_build_object(
    'createdOn', (r.created_at AT TIME ZONE 'Europe/Moscow')::date,
    'returnedOn', (max(a.at) FILTER (WHERE a.action IN ('request.reopen','request.repeat')) AT TIME ZONE 'Europe/Moscow')::date,
    'version', r.xmin::text || ':' || coalesce(max(a.id), 0)::text
  )
  FROM audit_log a WHERE a.entity_type = 'request' AND a.entity_id = r.id
)`;
