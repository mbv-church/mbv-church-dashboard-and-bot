import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { API_BASE } from '../../shared/api/base';
import { LoadingState } from '../../shared/ui';
import { apiPost } from '../../shared/api/client';
import type { CalendarEvent } from '../../../../../src/home-groups/events/contracts';
import type { EventAudience, EventChannel, EventMessage, EventRecipient, MessageContent } from '../../../../../src/home-groups/events/message-contracts';
import type { EventTemplate } from '../../../../../src/home-groups/events/message-contracts';
import type { EventFile } from '../../../../../src/home-groups/events/contracts';
import { useEventsQuery } from './queries';
import styles from './Events.module.css';

const names: Record<string, string> = {
  draft: 'Черновик', scheduled: 'Запланировано', sending: 'Отправляется', accepted: 'Принято провайдером',
  partial: 'Принято частично', failed: 'Ошибка', unknown: 'Результат неизвестен', excluded: 'Получатели недоступны',
  no_recipients: 'Нет получателей', cancelled: 'Отменено', pending: 'Ожидает отправки',
};
const roles = { participants: 'Участники', leaders: 'Ведущие', coordinators: 'Координаторы', distributors: 'Распределители' } as const;

interface Preview { message: EventMessage; eligible: number; total: number; recipients: EventRecipient[]; error: string | null }
interface JournalRow {
  personRef: string;
  address: string | null;
  reason: string | null;
  parts: { position: number; state: string; error: string | null; attempts: number; acceptedAt: string | null }[];
}
interface Person { ref: string; name: string; hasMax: boolean; hasEmail: boolean }
const time = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short' });
function local(at: string | null) { return at ? time.format(new Date(at)).replace(' ', 'T') : ''; }

export function EventMessagesPanel({ event, write, files, onOpenChange, onDirtyChange }: { event: CalendarEvent; write: boolean; files: EventFile[]; onOpenChange?: (open: boolean) => void; onDirtyChange?: (dirty: boolean) => void }) {
  const panel = useEventsQuery<EventMessage[]>('messages?event=' + event.id);
  const [selected, setSelected] = useState<string>();
  const [creating, setCreating] = useState<'leaders' | 'participants' | 'manual'>();
  const [dirty, setDirty] = useState(false);
  const message = panel.data?.find((row) => row.id === selected);
  const open = (id?: string, preset?: 'leaders' | 'participants' | 'manual') => { setSelected(id); setCreating(preset); onOpenChange?.(true); };
  const back = () => { if (dirty && !window.confirm('Вернуться с несохранёнными изменениями?')) return; setSelected(undefined); setCreating(undefined); onOpenChange?.(false); };
  const changed = useCallback((value: boolean) => { setDirty(value); onDirtyChange?.(value); }, [onDirtyChange]);
  const empty = (scope: 'leaders' | 'participants') =>
    !panel.data?.some((row) => row.audience.scope === 'campaign' && row.audience.roles.length === 1 && row.audience.roles.includes(scope));
  return <section className={styles.messagesPanel}>
    {(message || creating) ? <>
      <button type="button" className={styles.quiet} onClick={back}>← К событию</button>
      <MessageDetail key={message?.id ?? creating} write={write} message={message} event={event} onDirtyChange={changed}
        files={files} preset={creating} saved={(row) => { setCreating(undefined); setSelected(row.id); }} />
    </> : <>
    <div className={styles.sectionHeading}><h3>Сообщения</h3><small>{panel.data?.length ?? 0}</small></div>
    <p className={styles.hint}>Свои тексты и вложения для MAX или почты. Внутренние материалы не отправляются автоматически.</p>
    {panel.isPending && <LoadingState />}
    {panel.isError && <p role="alert">Не удалось загрузить сообщения. <button onClick={() => void panel.refetch()}>Повторить</button></p>}
    <ul className={styles.messageRows}>{panel.data?.map((row) => <li key={row.id}>
      <button className={styles.messageRow} aria-label={`${row.title} · ${row.channel === 'max' ? 'MAX' : 'Электронная почта'} · ${names[row.status] ?? row.status}`} onClick={() => open(row.id)}>
        <span><strong>{row.title}</strong><small>{row.channel === 'max' ? 'MAX' : 'Электронная почта'} · {names[row.status] ?? row.status}</small></span><span aria-hidden="true">›</span>
      </button>
    </li>)}</ul>
    {write && <div className={styles.toolbar}>
      {event.programId && empty('leaders') && <button onClick={() => open(undefined, 'leaders')}>Ведущим</button>}
      {event.programId && empty('participants') && <button onClick={() => open(undefined, 'participants')}>Участникам</button>}
      <button className={styles.quiet} onClick={() => open(undefined, 'manual')}>Добавить сообщение</button>
    </div>}
    </>}
  </section>;
}

export function MessageList({ program, write }: { program?: string; write: boolean }) {
  const [filter, setFilter] = useState('');
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<string>();
  const [batch, setBatch] = useState<Record<string, string>>({});
  const [result, setResult] = useState('');
  const [dirty, setDirty] = useState(false);
  const cache = useQueryClient();
  const query = useEventsQuery<EventMessage[]>('messages?' + new URLSearchParams({
    ...(program ? { campaign: program } : {}), ...(filter ? { status: filter } : {}), offset: String(offset),
  }));
  const detail = useEventsQuery<EventMessage>('messages/' + selected, selected !== undefined);
  const submit = async () => {
    if (!window.confirm('Запланировать выбранные сообщения по указанному московскому времени?')) return;
    try {
      const results = await apiPost<{ id: string; ok: boolean; message?: string }[]>('events/messages/batch', {
        items: Object.entries(batch).map(([id, at]) => ({ id, at, confirm: true, version: query.data?.find((row) => row.id === id)?.version })),
      });
      setResult(`Запланировано: ${results.filter((row) => row.ok).length}. ` + results.filter((row) => !row.ok)
        .map((row) => (query.data?.find((item) => item.id === row.id)?.title ?? 'Сообщение') + ' — ' + row.message).join(' '));
      setBatch({});
      await cache.invalidateQueries({ queryKey: ['events'] });
    } catch (reason) { setResult(reason instanceof Error ? reason.message : String(reason)); }
  };
  return <section className={styles.panel}>
    {selected ? <>
      <button className={styles.quiet} onClick={() => { if (!dirty || window.confirm('Вернуться с несохранёнными изменениями?')) setSelected(undefined); }}>← Все рассылки</button>
      {detail.isPending && <LoadingState />}
      {detail.isError && <p role="alert">Не удалось загрузить сообщение. <button onClick={() => void detail.refetch()}>Повторить</button></p>}
      {detail.data && <MessageDetail key={detail.data.id} message={detail.data} write={write} files={[]} saved={() => undefined} onDirtyChange={setDirty} />}
    </> : <>
    <h2>Рассылки</h2><p className={styles.muted}>Сообщения выбранной кампании. Время отправки — московское.</p>
    <label className={styles.statusFilter}>Статус<select value={filter} onChange={(e) => { setFilter(e.target.value); setOffset(0); setBatch({}); }}>
      <option value="">Все</option><option value="draft">Черновики</option><option value="scheduled">Запланировано</option><option value="errors">Ошибки</option>
    </select></label>
    {query.isError && <p role="alert">Не удалось загрузить рассылки. <button onClick={() => void query.refetch()}>Повторить</button></p>}
    {query.isPending && <LoadingState />}
    {!query.isPending && !query.isError && query.data?.length === 0 && <div className={styles.empty}><h3>{filter ? 'Нет сообщений с таким статусом' : 'Рассылок пока нет'}</h3><p>{filter ? 'Выберите другой статус или покажите все сообщения.' : 'Откройте событие в календаре, чтобы подготовить сообщение ведущим, участникам или другим получателям.'}</p></div>}
    <ul className={styles.messageRows}>{query.data?.map((row) => <li className={styles.batchRow} key={row.id}>
      {write && row.state === 'draft' && <input aria-label={'Выбрать ' + row.title} type="checkbox" checked={row.id in batch}
        onChange={(e) => { const next = { ...batch }; if (e.target.checked) next[row.id] = local(row.scheduledAt); else delete next[row.id]; setBatch(next); }} />}
      <button className={styles.messageRow} onClick={() => setSelected(row.id)}><span><strong>{row.title}</strong><small>{row.eventDate} · {row.channel.toUpperCase()}</small></span><span><small>{row.scheduledAt ? local(row.scheduledAt).replace('T', ' ') + ' МСК' : 'Время не задано'}</small><span className={styles.badge}>{names[row.status] ?? row.status}</span></span><span aria-hidden="true">›</span></button>
      {row.id in batch && <input aria-label={'Время для ' + row.title} type="datetime-local" value={batch[row.id]}
        onChange={(e) => setBatch({ ...batch, [row.id]: e.target.value })} />}
    </li>)}</ul>
    <div className={styles.toolbar}>
      {offset > 0 && <button onClick={() => { setOffset(offset - 50); setBatch({}); }}>Назад</button>}
      {query.data?.length === 50 && <button onClick={() => { setOffset(offset + 50); setBatch({}); }}>Далее</button>}
      {Object.keys(batch).length > 0 && <button onClick={() => void submit()}>Запланировать выбранные</button>}
    </div>
    {result && <p role="status">{result}</p>}
    </>}
  </section>;
}

function MessageDetail({ event, message, write, files, preset, saved, onDirtyChange }: {
  event?: CalendarEvent; message?: EventMessage; write: boolean; files: EventFile[];
  preset?: 'participants' | 'leaders' | 'manual'; saved: (m: EventMessage) => void; onDirtyChange?: (dirty: boolean) => void;
}) {
  const [editing, setEditing] = useState(!message);
  const [title, setTitle] = useState(message?.title ?? (preset === 'leaders' ? 'Ведущим' : preset === 'participants' ? 'Участникам' : ''));
  const [channel, setChannel] = useState<EventChannel>(message?.channel ?? 'max');
  const [content, setContent] = useState<MessageContent>(message?.content ?? { text: '', subject: '', files: [] });
  const [audience, setAudience] = useState<EventAudience>(message?.audience ?? {
    scope: event?.programId && preset !== 'manual' ? 'campaign' : 'manual',
    roles: preset === 'participants' || preset === 'leaders' ? [preset] : [], groups: [], include: [], exclude: [],
  });
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [scheduleDirty, setScheduleDirty] = useState(false);
  const [filePreview, setFilePreview] = useState<EventFile>();
  const [feedback, setFeedback] = useState('');
  useEffect(() => { onDirtyChange?.(dirty || scheduleDirty); }, [dirty, scheduleDirty, onDirtyChange]);
  useEffect(() => () => { onDirtyChange?.(false); }, [onDirtyChange]);
  useEffect(() => {
    if (!dirty && !scheduleDirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, scheduleDirty]);
  const [at, setAt] = useState(local(message?.scheduledAt ?? null));
  const [relative, setRelative] = useState(false);
  const [offset, setOffset] = useState('0');
  const [clock, setClock] = useState('07:00');
  const [previewing, setPreviewing] = useState(Boolean(message));
  const [journal, setJournal] = useState<number>();
  const cache = useQueryClient();
  const path = 'messages/' + message?.id;
  const programId = event?.programId ?? message?.programId;
  const attachments = useEventsQuery<EventFile[]>(path + '/files', Boolean(message));
  const preview = useEventsQuery<Preview>(path + '/preview', Boolean(message && previewing));
  const results = useEventsQuery<JournalRow[]>(path + '/journal?offset=' + journal, Boolean(message && journal !== undefined));
  const library = useEventsQuery<EventTemplate[]>('templates' + (programId ? '?campaign=' + programId : ''), write && editing);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const row = await apiPost<EventMessage>('events/' + (message ? path + '/save' : 'messages/create/' + event?.id),
        { title, channel, content, audience, version: message?.version });
      await cache.invalidateQueries({ queryKey: ['events'] });
      setEditing(false);
      setDirty(false);
      setPreviewing(true);
      saved(row);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const action = async (command: string) => {
    if (!window.confirm(command === 'send' ? 'Поставить это сообщение в очередь на отправку сейчас?' : 'Подтвердить действие с рассылкой?')) return;
    setBusy(true);
    setError(undefined);
    try {
      await apiPost('events/' + path + '/' + command, { version: message?.version, confirm: true, at, ...(command === 'schedule' && relative ? { offset: Number(offset), time: clock } : {}) });
      setScheduleDirty(false);
      setPreviewing(true);
      await cache.invalidateQueries({ queryKey: ['events'] });
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const resolve = async (person: string, position: number, verdict: 'accepted' | 'failed') => {
    const prompt = verdict === 'accepted'
      ? 'Подтверждаете, что провайдер принял эту часть?'
      : 'Подтверждаете, что провайдер точно не принял часть? После этого её можно будет отправить повторно.';
    if (!window.confirm(prompt)) return;
    try {
      await apiPost('events/' + path + '/resolve', { person, position, verdict, confirm: true });
      await cache.invalidateQueries({ queryKey: ['events'] });
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const saveTemplate = async (program: string | null) => {
    try {
      await apiPost('events/templates/create', { title, channel, content, audience, programId: program, eventId: event?.id ?? message?.eventId });
      await library.refetch();
      setError(undefined);
      setFeedback(program ? 'Шаблон сохранён в кампании.' : 'Шаблон сохранён в общей библиотеке.');
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const upload = async (file: File) => {
    setBusy(true);
    try {
      const response = await fetch(API_BASE + 'events/' + path + '/files?' + new URLSearchParams({ name: file.name }), {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
      });
      if (!response.ok) {
        const details = await response.json().catch(() => null) as { message?: string } | null;
        throw new Error(details?.message ?? 'Не удалось загрузить файл.');
      }
      await cache.invalidateQueries({ queryKey: ['events'] });
      setError(undefined);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const choices = [...new Map([...files, ...attachments.data ?? []].map((file) => [file.id, file])).values()];
  const editable = write && (!message || ['draft', 'scheduled'].includes(message.state));
  const visible = preview.data;
  return <div className={styles.messageCard}>
    <header className={styles.messageHeading}><div><h3>{message?.title || 'Новое сообщение'}</h3><p className={styles.hint}>{message?.eventDate ?? event?.date} · {(message?.channel ?? channel) === 'max' ? 'MAX' : 'Электронная почта'}</p></div><span className={styles.badge}>{message ? names[message.status] ?? message.status : 'Черновик'}</span></header>
    {editing && editable ? <form className={styles.form} onChange={() => setDirty(true)} onSubmit={(e) => void submit(e)}>
      <div className={styles.editGrid}><section className={styles.editSection}><h4>Сообщение</h4>
      <label>Название<input required maxLength={160} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      <label>Канал<select value={channel} onChange={(e) => {
        const next = e.target.value as EventChannel;
        setChannel(next);
        if (next === 'email') setAudience({ ...audience, scope: 'manual', roles: [], groups: [] });
      }}><option value="max">MAX</option><option value="email">Электронная почта</option></select></label>
      {channel === 'email' && <label>Тема письма<input maxLength={200} value={content.subject} onChange={(e) => setContent({ ...content, subject: e.target.value })} /></label>}
      <label>Текст<textarea maxLength={20000} value={content.text} onChange={(e) => setContent({ ...content, text: e.target.value })} /></label>
      </section><section className={styles.editSection}><h4>Получатели</h4>
      {channel === 'max' && <label>Охват<select value={audience.scope} onChange={(e) => setAudience({ ...audience, scope: e.target.value as EventAudience['scope'] })}>
        {programId && <option value="campaign">Участники этой кампании</option>}
        <option value="groups">Все функционирующие домашние группы</option><option value="manual">Только выбранные люди</option>
      </select></label>}
      {audience.scope !== 'manual' && <>
        <div className={styles.toolbar}>{Object.entries(roles).map(([key, label]) => {
          const value = key as keyof typeof roles;
          return <label className={styles.checkbox} key={key}><input type="checkbox" checked={audience.roles.includes(value)}
            onChange={(e) => setAudience({ ...audience, roles: e.target.checked ? [...audience.roles, value] : audience.roles.filter((r) => r !== value) })} />{label}</label>;
        })}</div>
        <label>Номера групп через запятую
          <input defaultValue={audience.groups.join(', ')} inputMode="text" onBlur={(e) => {
            const values = e.target.value.split(',').map((x) => x.trim()).filter(Boolean);
            if (values.every((x) => /^\d+$/.test(x) && Number.isSafeInteger(Number(x)) && Number(x) > 0)) setAudience({ ...audience, groups: values.map(Number) });
            else setError('Введите номера групп через запятую.');
          }} />
        </label>
      </>}
      <RecipientPicker audience={audience} onChange={(value) => { setAudience(value); setDirty(true); }} email={channel === 'email'} knownPeople={preview.data?.recipients} />
      </section></div>
      {choices.length > 0 && <fieldset><legend>Вложения сообщения</legend>{choices.map((file) => <label className={styles.checkbox} key={file.id}>
        <input type="checkbox" checked={content.files.includes(file.id)}
          onChange={(e) => setContent({ ...content, files: e.target.checked ? [...content.files, file.id] : content.files.filter((id) => id !== file.id) })} />
        {file.filename}
      </label>)}</fieldset>}
      {library.data && library.data.length > 0 && <label>Вставить шаблон<select value="" onChange={(e) => {
        const template = library.data.find((item) => item.id === e.target.value);
        if (!template || (template.content.audience.scope === 'campaign' && !programId)) return;
        setTitle(template.title); setChannel(template.channel); setContent(template.content.content); setAudience(template.content.audience); setDirty(true);
      }}><option value="">Выберите шаблон</option>{library.data.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>}
      {message?.state === 'scheduled' && <p>Изменения применятся к отправке {local(message.scheduledAt).replace('T', ' ')} по Москве.</p>}
      <p className={styles.hint}>Сохранение не запускает отправку. Получатели и расписание доступны в карточке сохранённого сообщения.</p>
      <div className={styles.messageActions}>
        <button className={styles.primary} type="submit" disabled={busy}>Сохранить сообщение</button>
        {message && <button type="button" onClick={() => {
          setTitle(message.title); setChannel(message.channel); setContent(message.content); setAudience(message.audience); setEditing(false); setDirty(false);
        }}>Отмена</button>}
        <details className={styles.disclosure}><summary>Сохранить как шаблон</summary><div className={styles.toolbar}><button type="button" disabled={busy || !title} onClick={() => void saveTemplate(null)}>В общую библиотеку</button>
        {programId && <button type="button" disabled={busy || !title} onClick={() => void saveTemplate(programId)}>В шаблоны кампании</button>}</div></details>
      </div>
    </form> : message && <>
      <div className={styles.deliveryGrid}>
        <section className={styles.messageContent} aria-label="Сообщение">
          <h4>Сообщение</h4>
          {message.content.subject && <p><strong>{message.content.subject}</strong></p>}
          <p className={styles.text}>{message.content.text || 'Только вложения'}</p>
          {attachments.isPending && <p role="status">Загружаем вложения…</p>}
          {attachments.isError && <p role="alert">Не удалось загрузить вложения. <button onClick={() => void attachments.refetch()}>Повторить</button></p>}
          <ul className={styles.fileList}>{attachments.data?.map((file) => <li key={file.id}>
            <button className={styles.fileTile} type="button" onClick={() => setFilePreview(file)}>
              <span className={styles.fileType}>{file.mime === 'application/pdf' ? 'PDF' : 'IMG'}</span><span>{file.filename}<small>Открыть предпросмотр</small></span>
            </button>
          </li>)}</ul>
          {message.content.files.length > 0 && <p className={styles.hint}>В отправку включены выбранные вложения сообщения.</p>}
          {write && message.state === 'draft' && <details className={styles.disclosure}><summary>Добавить вложение</summary><label>Загрузить вложение сообщения<input type="file" accept="image/png,image/jpeg,application/pdf" disabled={busy}
            onChange={(e) => { const selected = e.target.files?.[0]; if (selected) void upload(selected); e.target.value = ''; }} /></label></details>}
        </section>
        <section className={styles.deliverySettings} aria-label="Получатели и время">
          <h4>Получатели</h4>
          <p className={styles.hint}>{message.audience.scope === 'manual' ? 'Только выбранные люди' : message.audience.scope === 'campaign' ? 'Участники этой кампании' : 'Все функционирующие домашние группы'}</p>
          {message.audience.roles.length > 0 && <p>{message.audience.roles.map((role) => roles[role]).join(', ')}</p>}
          {message.audience.groups.length > 0 && <p className={styles.hint}>Группы: {message.audience.groups.join(', ')}</p>}
          {message.state === 'started' ? <>
            <p className={styles.hint}>Состав зафиксирован при старте отправки.</p>
            <button onClick={() => setJournal(journal === undefined ? 0 : undefined)}>Журнал отправки</button>
          </> : <>
            {preview.isPending && previewing && <p role="status">Проверяем получателей…</p>}
            {preview.isError && <p role="alert">Не удалось открыть предпросмотр. <button onClick={() => void preview.refetch()}>Повторить</button></p>}
            {visible && previewing && <>
              <p className={styles.recipientCount}>Доступны {visible.eligible} из {visible.total}</p>
              <p className={styles.hint}>Состав может измениться к отправке. Исключения имеют приоритет.</p>
              {visible.total <= 3 ? <ul className={styles.recipientList}>{visible.recipients.map((person) => <li key={person.personRef}><strong>{person.name}</strong><small>{person.reason ?? 'Доступен'}{person.manuallyAdded && ' · добавлен вручную'}</small></li>)}</ul>
                : <details className={styles.disclosure}><summary>Посмотреть получателей</summary><ul className={styles.recipientList}>{visible.recipients.map((person) => <li key={person.personRef}>{person.name}<small>{person.reason ?? 'Доступен'}{person.manuallyAdded && ' · добавлен вручную'}</small></li>)}</ul></details>}
              {visible.error && <p className={styles.deliveryWarning} role="status">{visible.error}</p>}
            </>}
            <button className={styles.quiet} onClick={() => { setPreviewing(true); void preview.refetch(); }}>Обновить получателей</button>
          </>}
          <section className={styles.scheduleBlock}>
            <h4>{message.state === 'started' ? 'Время отправки' : message.state === 'cancelled' ? 'Прежнее расписание' : message.scheduledAt ? 'Когда отправим' : 'Когда отправить'}</h4>
            <p className={styles.hint}>{message.scheduledAt ? local(message.scheduledAt).replace('T', ' ') + ' · Москва' : 'Время пока не задано · Москва'}</p>
            {editable && <>
              <details className={styles.disclosure}><summary>Относительно дня события</summary>
                <label className={styles.checkbox}><input type="checkbox" checked={relative} onChange={(e) => { setRelative(e.target.checked); setScheduleDirty(true); }} /> Относительно даты события</label>
              </details>
              {relative ? <div className={styles.dateFields}>
                <label>Смещение, дней<input type="number" min={-30} max={30} value={offset} onChange={(e) => { setOffset(e.target.value); setScheduleDirty(true); }} /></label>
                <label>Время (Москва)<input type="time" value={clock} onChange={(e) => { setClock(e.target.value); setScheduleDirty(true); }} /></label>
              </div> : <label>Дата и время (Москва)<input type="datetime-local" value={at} onChange={(e) => { setAt(e.target.value); setScheduleDirty(true); }} /></label>}
              <button className={styles.scheduleButton} disabled={busy || preview.isFetching || !visible || Boolean(visible.error) || visible.eligible === 0 || (relative ? !clock || !offset.trim() || !Number.isInteger(Number(offset)) || Math.abs(Number(offset)) > 30 : !at)} onClick={() => void action('schedule')}>{message.state === 'scheduled' ? 'Изменить время' : 'Запланировать'}</button>
            </>}
          </section>
        </section>
      </div>
      <footer className={styles.messageActions}>
        {write && <details className={styles.disclosure}><summary>Другие действия</summary><div className={styles.secondaryActions}>
          {editable && <button disabled={busy || preview.isFetching || !visible || Boolean(visible.error) || visible.eligible === 0} onClick={() => void action('send')}>Отправить сейчас</button>}
          {message.state !== 'cancelled' && <button className={styles.danger} disabled={busy} onClick={() => void action('cancel')}>{message.state === 'started' ? 'Отменить оставшиеся' : 'Отменить отправку'}</button>}
          {['failed', 'partial'].includes(message.status) && <button disabled={busy} onClick={() => void action('retry')}>Повторить ошибки</button>}
        </div></details>}
        {editable && <button className={styles.primary} onClick={() => {
          setTitle(message.title); setChannel(message.channel); setContent(message.content); setAudience(message.audience); setEditing(true);
        }}>Изменить сообщение</button>}
      </footer>
    </>}
    {filePreview && <section className={styles.preview} aria-label="Предпросмотр вложения">
      <div className={styles.toolbar}><a href={API_BASE + 'events/' + path + '/files/' + filePreview.id + '?download=1'}>Скачать {filePreview.filename}</a><button onClick={() => setFilePreview(undefined)}>Закрыть просмотр</button></div>
      {filePreview.mime === 'application/pdf' ? <><iframe title={filePreview.filename} sandbox="" src={API_BASE + 'events/' + path + '/files/' + filePreview.id} /><p className={styles.hint}>Если PDF не открылся, скачайте файл по ссылке выше.</p></>
        : <img alt={filePreview.filename} src={API_BASE + 'events/' + path + '/files/' + filePreview.id} onError={() => setError('Не удалось показать изображение. Скачайте оригинал по ссылке.')} />}
    </section>}
    {feedback && <p role="status">{feedback}</p>}
    {journal !== undefined && <>
      {results.isError && <p role="alert">Не удалось открыть журнал.</p>}
      <ul>{results.data?.map((row) => <li key={row.personRef}>{row.personRef}{row.reason ? ' · ' + row.reason : ''} {row.parts.map((part) =>
        <div key={part.position}>Часть {part.position} · {names[part.state] ?? part.state} · попыток {part.attempts}
          {write && part.state === 'unknown' && <div className={styles.toolbar}>
            <button type="button" onClick={() => void resolve(row.personRef, part.position, 'accepted')}>Провайдер принял</button>
            <button type="button" onClick={() => void resolve(row.personRef, part.position, 'failed')}>Провайдер отклонил</button>
          </div>}
        </div>)}</li>)}</ul>
      {journal > 0 && <button onClick={() => setJournal(journal - 50)}>Назад</button>}
      {results.data?.length === 50 && <button onClick={() => setJournal(journal + 50)}>Далее</button>}
    </>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

function RecipientPicker({ audience, onChange, email, knownPeople }: { audience: EventAudience; onChange: (a: EventAudience) => void; email: boolean; knownPeople?: EventRecipient[] }) {
  const [search, setSearch] = useState('');
  const [without, setWithout] = useState(email);
  const [known, setKnown] = useState<Record<string, string>>({});
  const [mailFor, setMailFor] = useState<Person>();
  const [address, setAddress] = useState('');
  const [source, setSource] = useState('');
  const [consent, setConsent] = useState(false);
  const [feedback, setFeedback] = useState<string>();
  const people = useEventsQuery<Person[]>('recipients?search=' + encodeURIComponent(search), search.trim().length >= 3);
  const toggle = (kind: 'include' | 'exclude', person: Person) => {
    setKnown({ ...known, [person.ref]: person.name });
    onChange({ ...audience, [kind]: audience[kind].includes(person.ref) ? audience[kind].filter((r) => r !== person.ref) : [...audience[kind], person.ref] });
  };
  return <details className={styles.disclosure} open={audience.scope === 'manual' ? true : undefined}>
    <summary>Уточнить получателей · добавлено {audience.include.length}, исключено {audience.exclude.length}</summary>
    {(['include', 'exclude'] as const).map((kind) => <ul key={kind} className={styles.list}>{audience[kind].map((person) =>
      <li key={person}>{kind === 'include' ? '+' : '−'} {known[person] ?? knownPeople?.find((row) => row.personRef === person)?.name ?? person}
        <button type="button" onClick={() => onChange({ ...audience, [kind]: audience[kind].filter((item) => item !== person) })}>Убрать</button></li>)}</ul>)}
    <label>Поиск в справочнике<input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Не меньше трёх букв" /></label>
    <label className={styles.checkbox}><input type="checkbox" checked={without} onChange={(e) => setWithout(e.target.checked)} /> Без MAX или выбрали почту</label>
    <ul className={styles.list}>{people.data?.filter((p) => !without || !p.hasMax).map((person) => <li key={person.ref}>
      <span className={styles.personName}>{person.name}</span>
      <button type="button" aria-pressed={audience.include.includes(person.ref)} onClick={() => toggle('include', person)}>{audience.include.includes(person.ref) ? 'Добавлен' : 'Добавить'}</button>
      <button type="button" aria-pressed={audience.exclude.includes(person.ref)} onClick={() => toggle('exclude', person)}>Исключить</button>
      {email && <button type="button" onClick={() => { setMailFor(person); setAddress(''); setSource(''); setConsent(false); }}>Адрес для материалов</button>}
    </li>)}</ul>
    {mailFor && <div className={styles.form}>
      <p>{mailFor.name}</p>
      <label>Email<input type="email" value={address} onChange={(e) => setAddress(e.target.value)} /></label>
      <label>Источник разрешения<input value={source} onChange={(e) => setSource(e.target.value)} /></label>
      <label className={styles.checkbox}><input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> Человек согласился получать материалы</label>
      <div className={styles.toolbar}>
        <button type="button" disabled={!consent || !address || !source} onClick={() => void apiPost(
          'events/recipients/' + mailFor.ref + '/email', { email: address, source, consent },
        ).then(() => { setMailFor(undefined); setFeedback('Адрес сохранён.'); }, (error: Error) => setFeedback(error.message))}>Сохранить контакт</button>
        <button type="button" onClick={() => void apiPost('events/recipients/' + mailFor.ref + '/email', { disabled: true })
          .then(() => { setMailFor(undefined); setFeedback('Письма отключены.'); }, (error: Error) => setFeedback(error.message))}>Отключить письма</button>
      </div>
    </div>}
    {feedback && <p role="status">{feedback}</p>}
  </details>;
}
