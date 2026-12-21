import { assignmentChoices, responsibleKey } from '../responsible';
import { useId, useState, type ChangeEvent } from 'react';
import { ru } from '../../../shared/i18n/ru';
import { Button } from '../../../shared/ui';
import { useFormMeta } from '../../create/useFormMeta';
import type { WorkSubject } from './subject';
import styles from './work.module.css';
import { WorkNoticeLine } from './WorkNotice';
import type { RequestWorkState } from './useRequestWork';

const w = ru.requests.work;

/** «В работе у»: сохраняется сразу по выбору, отдельной кнопки нет. */
export function AssignSelect({ r, work }: { r: WorkSubject; work: RequestWorkState }) {
  const headId = useId();
  const meta = useFormMeta();
  // Выбранное, пока запрос идёт: без этого список на миг прыгал бы обратно на прежнего координатора.
  const [chosen, setChosen] = useState<string | null>(null);

  const current = responsibleKey(r.responsible, r.responsibleId);
  const coordinators = assignmentChoices(meta.data);
  const extra = current && !coordinators.some(c => c.key === current);
  const value = chosen ?? current;

  const change = async (e: ChangeEvent<HTMLSelectElement>) => {
    const next = e.target.value;
    setChosen(next);
    const option = coordinators.find(c => c.key === next);
    await work.assign(option?.name ?? null, meta.data?.coordinatorOptions ? option?.id ?? null : undefined);
    // После успеха список уже перечитан, после ошибки возвращаемся к прежнему.
    setChosen(null);
  };

  return (
    <section className={styles.block} aria-labelledby={headId}>
      <h4 id={headId} className={styles.h4}>
        {w.assignLabel}
      </h4>
      <select
        className={styles.select}
        aria-labelledby={headId}
        value={value}
        disabled={work.pending || meta.isPending || meta.isError}
        onChange={(e) => void change(e)}
      >
        <option value="">{w.assignNobody}</option>
        {extra && <option value={current} disabled>{r.responsible}{r.responsibleId === null && ' (без привязки)'}</option>}
        {coordinators.map(c => (
          <option key={c.key} value={c.key}>
            {c.label}
          </option>
        ))}
      </select>
      {work.pending && chosen !== null && <p className={styles.hint}>{w.assignSaving}</p>}
      {meta.isPending && <p className={styles.hint}>{w.assignLoading}</p>}
      {meta.isError && (
        <div className={styles.row}>
          <p className={styles.hint}>{w.assignListFailed}</p>
          <Button onClick={() => void meta.refetch()}>{ru.states.retry}</Button>
        </div>
      )}
      <WorkNoticeLine notice={work.notice} block="assign" />
    </section>
  );
}
