import { requestId } from '../../shared/uuid';
import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { apiPost } from '../../shared/api/client';
import { addEventDays, isEventDate, moscowDate, type CampaignFields, type CampaignPreview, type CampaignSummary } from '../../../../../src/home-groups/events/contracts';
import { useEventsQuery } from './queries';
import styles from './Events.module.css';

interface ChangePreview {
  days: number;
  changes: { id: string; date: string; dateAfter: string; title: string; outside: boolean; shift: boolean }[];
  blocked: { title: string; date: string }[];
  removed: { id: string }[];
  messages: { id: string; title: string; before: string; after: string; relative: boolean; state: string }[];
}

export function CampaignForm({ campaign, close, complete }: {
  campaign?: CampaignSummary; close: () => void; complete: (result: CampaignSummary) => void;
}) {
  const [key] = useState(() => requestId());
  const [fields, setFields] = useState<CampaignFields>(campaign ?? {
    title: '', description: '', startDate: moscowDate(), durationDays: 40, registrationOpen: moscowDate(), registrationClose: '',
  });
  const [shift, setShift] = useState(true);
  const [change, setChange] = useState<ChangePreview>();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const query = useEventsQuery<CampaignPreview>('campaigns/preview', !campaign);
  const cache = useQueryClient();
  const end = isEventDate(fields.startDate) && fields.durationDays >= 1 && fields.durationDays <= 3660
    ? addEventDays(fields.startDate, fields.durationDays - 1) : '';
  const update = <K extends keyof CampaignFields>(name: K, value: CampaignFields[K]) => {
    setFields({ ...fields, [name]: value });
    setChange(undefined);
    setConfirmed(false);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const payload = { ...fields, registrationClose: end, shift, version: campaign?.version };
      if (campaign && !change) {
        setChange(await apiPost<ChangePreview>(`events/campaigns/${campaign.id}/change-preview`, payload));
        return;
      }
      const previous = campaign ? undefined : query.data?.current;
      const result = campaign
        ? await apiPost<CampaignSummary>(`events/campaigns/${campaign.id}/change`, { ...payload, confirm: confirmed })
        : await apiPost<CampaignSummary>('events/campaigns/create', {
          ...payload, key, previousId: previous?.id ?? null, previousVersion: previous?.version ?? null,
          cancelling: previous?.cancelling ?? 0, confirmArchive: confirmed,
        });
      await cache.invalidateQueries({ queryKey: ['events'] });
      complete(result);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setConfirmed(false);
      if (!campaign) void query.refetch();
    } finally { setBusy(false); }
  };
  const previous = campaign ? undefined : query.data?.current;
  return <form className={styles.form} onSubmit={(event) => void submit(event)}>
    <h3>{campaign ? 'Параметры кампании' : 'Новая кампания'}</h3>
    <label>Тема<input required maxLength={160} value={fields.title} onChange={(e) => update('title', e.target.value)} /></label>
    <label>Описание<textarea maxLength={12000} value={fields.description} onChange={(e) => update('description', e.target.value)} /></label>
    <div className={styles.fields}>
      <label>Открытие записи<input required type="date" value={fields.registrationOpen} onChange={(e) => update('registrationOpen', e.target.value)} /></label>
      <label>Старт программы<input required type="date" value={fields.startDate} onChange={(e) => update('startDate', e.target.value)} /></label>
      <label>Длительность, дней<input required type="number" min={1} max={3660} value={fields.durationDays || ''}
        onChange={(e) => update('durationDays', Number(e.target.value))} /></label>
      <label>Последний день программы, записи и выдачи наборов<input type="date" readOnly value={end} /></label>
    </div>
    {campaign && fields.startDate !== campaign.startDate && <label className={styles.checkbox}>
      <input type="checkbox" checked={shift} onChange={(e) => { setShift(e.target.checked); setChange(undefined); setConfirmed(false); }} />
      Сдвинуть будущие события и пересмотреть затронутое расписание
    </label>}
    {!campaign && query.isError && <p role="alert">Не удалось проверить текущую кампанию. <button type="button" onClick={() => void query.refetch()}>Повторить</button></p>}
    {previous && <div className={styles.notice}>
      <p>«{previous.title}» перейдёт в архив, её запись закроется. Будут отменены оставшиеся отправки ({previous.cancelling}).</p>
      <label className={styles.checkbox}><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> Подтверждаю архивирование</label>
    </div>}
    {change && <div className={styles.notice}>
      {change.removed.length > 0 && <p>Будут убраны пустые заготовки · {change.removed.length}</p>}
      {change.blocked.length > 0 && <p role="alert">Сокращение недоступно. Проверьте события: {change.blocked.map((item) => item.title || item.date).join(', ')}.</p>}
      <ul>{change.changes.filter((event) => event.shift || event.outside).map((event) =>
        <li key={event.id}>{event.title || 'Событие'} · {event.date}{event.shift && ' → ' + event.dateAfter}{event.outside && ' · вне программы'}</li>)}</ul>
      {change.messages.length > 0 && <><h4>Затронутые сообщения</h4><ul>{change.messages.map((message) => {
        const time = new Intl.DateTimeFormat('ru', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Moscow' });
        return <li key={message.id}>{message.title} · {time.format(new Date(message.before))} → {time.format(new Date(message.after))}
          {message.relative ? ' · смещение от события' : ' · заданное время'}{message.state === 'scheduled' && ' · вернётся в черновик'}</li>;
      })}</ul></>}
      <label className={styles.checkbox}><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> Подтверждаю изменения программы</label>
    </div>}
    {error && <p role="alert">{error}</p>}
    <div className={styles.toolbar}>
      <button type="submit" disabled={busy || (!campaign && !query.data) || Boolean((previous || change) && !confirmed) || Boolean(change?.blocked.length)}>
        {campaign ? (change ? 'Сохранить' : 'Проверить изменения') : 'Создать кампанию'}
      </button>
      <button type="button" onClick={close}>Отмена</button>
    </div>
  </form>;
}

interface Deletion {
  everIssued: boolean;
  everSent: boolean;
  uncertain: boolean;
  events: number;
  requests: number;
  cancelling: number;
  registered: number;
  version: number;
}

export function DeleteCampaign({ row, onDelete }: { row: CampaignSummary; onDelete: () => void }) {
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const path = `campaigns/${row.id}`;
  const preview = useEventsQuery<Deletion>(path + '/delete-preview', show);
  const cache = useQueryClient();
  const info = preview.data;
  const remove = async () => {
    if (!info) return;
    setBusy(true);
    try {
      await apiPost('events/' + path + '/delete', { version: info.version, confirm: true });
      onDelete();
      await cache.invalidateQueries({ queryKey: ['events'] });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      void preview.refetch();
    } finally { setBusy(false); }
  };
  return <div>
    <button type="button" aria-expanded={show} onClick={() => setShow(!show)}>Удалить кампанию</button>
    {show && <div className={styles.notice}>
      {preview.isFetching && <p>Проверяем последствия удаления…</p>}
      {preview.isError && <p role="alert">Не удалось проверить последствия. <button onClick={() => void preview.refetch()}>Повторить</button></p>}
      {info && <p>Из календаря будут убраны события ({info.events}) и материалы. Запланированные отправки ({info.cancelling}) будут отменены.
        Регистрации ({info.registered}), анкеты и заявки ({info.requests}) сохранятся.</p>}
      {info && (info.everIssued || info.everSent || info.uncertain)
        ? <p role="alert">Удаление недоступно из-за истории выдач или отправок.</p>
        : <button disabled={!info || busy} type="button" onClick={() => void remove()}>Подтвердить удаление</button>}
      {error && <p role="alert">{error}</p>}
    </div>}
  </div>;
}
