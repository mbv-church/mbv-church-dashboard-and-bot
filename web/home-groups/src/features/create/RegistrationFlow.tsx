import { useMemo, useState, type ReactNode } from 'react';
import type { FormMeta, IntakeCampaign } from '@contracts';
import { registrationCardUrl, registrationQrUrl } from '../../shared/api/base';
import { ru } from '../../shared/i18n/ru';
import { Button } from '../../shared/ui';
import styles from './Create.module.css';
import { LinkButton } from './LinkButton';
import { RecordForm, type CreatedRecord } from './RecordForm';
import { registrationSpec } from './specs';

interface Registered {
  id: number;
  registrationNo?: number;
  campaign?: IntakeCampaign;
  eventRegistration?: boolean;
}

/**
 * Регистрация участника: форма, затем номер с QR и «Зарегистрировать ещё». Одна и та же в окне приложения и на
 * отдельной странице `/registration`, поэтому лежит отдельно от обоих. `onClose` есть только у окна: на
 * странице нет ни «Отмены», ни «Готово», человек просто берёт следующего.
 */
export function RegistrationFlow({
  joinOnly = false,
  meta,
  onClose,
  onBusyChange,
  footnote,
}: {
  joinOnly?: boolean;
  meta: FormMeta;
  onClose?: () => void;
  onBusyChange?: (busy: boolean) => void;
  /** Строка внизу и формы, и результата. */
  footnote?: ReactNode;
}) {
  const spec = useMemo(() => {
    const form = registrationSpec(meta);
    if (!joinOnly) return form;
    return {
      ...form,
      intro: 'Заявка на подбор домашней группы',
      fields: form.fields.filter((field) => !['mdgStatus', 'knownGroup', 'leaderName'].includes(field.name)),
      initial: { ...form.initial, mdgStatus: 'join' },
      hidden: { ...form.hidden, mdgStatus: 'join' },
    };
  }, [meta, joinOnly]);
  const [done, setDone] = useState<Registered | null>(null);
  // Новый ключ пересоздаёт форму целиком: проще и надёжнее, чем обнулять каждое поле и ошибки.
  const [round, setRound] = useState(0);

  const registered = (c: CreatedRecord) => setDone(c);

  if (done) {
    return (
      <RegistrationDone
        done={done}
        onAnother={() => {
          setDone(null);
          setRound((r) => r + 1);
        }}
        onClose={onClose}
        footnote={footnote}
      />
    );
  }

  return (
    <>
      {meta.intakeCampaign && <p className={styles.hint}>В рамках кампании · {meta.intakeCampaign.title}</p>}
      <RecordForm
      key={round}
      spec={spec}
      path="people/create"
      submitLabel={ru.create.registration.submit}
      busyLabel={ru.create.registration.submitting}
      onClose={onClose}
      onCreated={registered}
      onBusyChange={onBusyChange}
      footnote={<>{meta.intakeCampaign && <p className={styles.hint}>Заявка также зарегистрирует участника на кампанию.</p>}{footnote}</>}
      />
    </>
  );
}

function RegistrationDone({
  done,
  onAnother,
  onClose,
  footnote,
}: {
  done: Registered;
  onAnother: () => void;
  onClose?: () => void;
  footnote?: ReactNode;
}) {
  const r = ru.create.registration;
  const [qrFailed, setQrFailed] = useState(false);
  const number = done.registrationNo;
  const lastDay = done.campaign?.lastDay.split('-').reverse().join('.');
  return (
    <div className={styles.done}>
      <p className={styles.doneText} role="status">
        <span className={styles.doneTitle}>{number === undefined ? 'Данные приняты' : r.doneTitle}</span>
        {number !== undefined && <span>{r.doneNumber(number)}</span>}
        {done.campaign && <><br />{done.campaign.title}<br />Последний день выдачи · {lastDay}</>}
      </p>
      {number === undefined ? null : qrFailed ? (
        <p className={styles.hint}>{r.qrFailed}</p>
      ) : (
        <img
          className={styles.qr}
          src={registrationQrUrl(done.id, done.eventRegistration ? number : undefined)}
          alt={r.qrAlt(number)}
          width={200}
          height={200}
          onError={() => setQrFailed(true)}
        />
      )}
      <div className={styles.doneActions}>
        {number !== undefined && <LinkButton href={registrationCardUrl(done.id, done.eventRegistration ? number : undefined)} variant="primary">
          {r.printCard}
        </LinkButton>}
        <Button onClick={onAnother}>{r.another}</Button>
        {onClose && <Button onClick={onClose}>{r.done}</Button>}
      </div>
      {footnote}
    </div>
  );
}
