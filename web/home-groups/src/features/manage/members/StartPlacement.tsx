import { useState } from 'react';
import { useAppNav } from '../../../shared/nav';
import { Button, Modal } from '../../../shared/ui';
import { useManageAction } from '../useManage';
import { refreshAfterContact } from './refresh';
import styles from './Members.module.css';

/** Открываем подбор, сохраняя прежние группы до решения координатора. */
export function StartPlacement({ personKey, fio }: { personKey: string; fio: string }) {
  const nav = useAppNav();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const { run, busy } = useManageAction(refreshAfterContact);
  const start = async () => {
    setError('');
    const result = await run(`people/${personKey}/placement`, {});
    if (!result) return;
    if (!result.ok) { setError(result.message); return; }
    const id = (result.data as { requestId?: number })?.requestId;
    if (!id) { setError('Не удалось открыть заявку. Обновите список.'); return; }
    setOpen(false);
    nav.openRequest(id);
  };
  return (
    <>
      <Button size="sm" aria-label={`Повторный подбор для ${fio}`} onClick={() => { setError(''); setOpen(true); }}>
        Повторный подбор
      </Button>
      {open && (
        <Modal title="Подобрать другую группу" onClose={() => { if (!busy) setOpen(false); }}>
          <p><b>{fio}</b></p>
          <p>Откроется действующая заявка на подбор. Если её нет, будет создана новая.</p>
          <p>При утверждении можно выбрать, из каких групп человек выйдет. До этого состав не изменится.</p>
          {error && <p role="alert">{error}</p>}
          <div className={styles.rowActions}>
            <Button disabled={busy} onClick={() => setOpen(false)}>Отмена</Button>
            <Button variant="primary" disabled={busy} onClick={() => void start()}>Перейти к подбору</Button>
          </div>
        </Modal>
      )}
    </>
  );
}
