import { useCanChange } from '../../shared/access';
import { useId, useState } from 'react';
import type { GroupBrief, RequestItem } from '@contracts';
import { ru } from '../../shared/i18n/ru';
import { Button, Modal } from '../../shared/ui';
import { GroupPicker } from './GroupPicker';
import { needsResponsible, proposalOf } from './model';
import { RejectForm } from './RejectForm';
import styles from './Requests.module.css';
import type { ActionNotice, RequestActionsState } from './useRequestActions';

const a = ru.requests.act;

/** Открыта ли заявка для действий: у утверждённых и аннулированных кнопок нет. */
export const isActionable = (r: RequestItem): boolean => r.bucket !== 'done' && r.bucket !== 'cancelled';

/** Подтверждение или ошибка последнего действия. Ошибка — alert, чтобы скринридер прочитал сразу. */
export function ActionNoticeLine({ notice }: { notice: ActionNotice | null }) {
  if (!notice) return null;
  return notice.kind === 'error' ? (
    <p className={styles.noticeError} role="alert">
      {notice.text}
    </p>
  ) : (
    <p className={styles.noticeOk} role="status">
      {notice.text}
    </p>
  );
}

/**
 * Кнопки решения. Предложение — только предложение: человек считается распределённым после
 * нажатия «Утвердить» на этой заявке, поэтому «утвердить всё» здесь нет и не будет.
 * Без плана (нужна помощь) остаются «Другая группа» и «Нужен звонок».
 */
export function RequestActions({ r, act }: { r: RequestItem; act: RequestActionsState }) {
  const hintId = useId();
  const respHintId = useId();
  const canChange = useCanChange();
  if (!isActionable(r) || !canChange) return null;
  const proposal = proposalOf(r);
  const group = proposal?.main.group;
  // Группу выбрал координатор: это его решение, а не слабый расчёт — «Утвердить» обычная.
  const weak = r.bucket === 'human' && !proposal?.chosen;
  // Данные изменились после закрепления: группа считалась по старым, поэтому «Утвердить» —
  // не главное действие, пока предложение не пересчитано.
  const stale = proposal?.dataChanged === true;
  const rematch = (
    <Button
      variant={stale ? 'primary' : 'default'}
      disabled={act.pending}
      aria-describedby={hintId}
      onClick={() => void act.rematch()}
    >
      {act.pending && act.pendingKind === 'rematch' ? ru.requests.rematch.running : ru.requests.rematch.button}
    </Button>
  );
  const noResp = needsResponsible(r);
  return (
    <>
      {noResp && (
        <p id={respHintId} className={styles.needResp}>
          {a.needResponsible}
        </p>
      )}
      <div className={styles.actions} role="group" aria-label={a.groupsLabel} aria-busy={act.pending}>
        {stale && rematch}
        {group && (
          <Button
            variant={stale ? 'default' : 'primary'}
            disabled={act.pending || noResp}
            aria-describedby={noResp ? respHintId : undefined}
            aria-label={weak ? a.approveAnywayAria(group.code) : a.approveAria(group.code)}
            onClick={() => void act.approve(group)}
          >
            {weak ? ru.requests.approveAnyway : ru.requests.approve}
          </Button>
        )}
        <Button
          disabled={act.pending}
          aria-label={a.otherGroupAria}
          onClick={() => act.open({ requestId: r.id, kind: 'pick' })}
        >
          {a.otherGroup}
        </Button>
        {group && (
          <Button
            disabled={act.pending}
            aria-label={a.rejectAria(group.code)}
            onClick={() => act.open({ requestId: r.id, kind: 'reject', group })}
          >
            {a.reject}
          </Button>
        )}
        {!stale && rematch}
        <Button
          disabled={act.pending}
          aria-label={r.callback ? a.noCallAria : a.needCallAria}
          onClick={() => void act.setNeedCall(!r.callback)}
        >
          {r.callback ? a.noCall : a.needCall}
        </Button>
      </div>
      <p id={hintId} className={styles.rematchHint}>
        {ru.requests.rematch.hint}
      </p>
    </>
  );
}

function ParticipationDialog({ r, act, group, force }: {
  r: RequestItem; act: RequestActionsState; group: GroupBrief; force: boolean;
}) {
  const [checked, setChecked] = useState<string[]>([]);
  const previous = (r.participations ?? []).filter((m) => m.groupId !== group.id);
  const selected = previous.filter((m) => checked.includes(m.membershipKey))
    .map(({ groupId, membershipKey }) => ({ groupId, membershipKey }));
  return (
    <Modal title="Участие в других группах" onClose={act.close}>
      <p>{r.fio} · новая группа <b>{group.code}</b> · {group.leader}</p>
      <fieldset className={styles.memberships} disabled={act.pending}>
        <legend>Из каких групп человек выходит?</legend>
        {previous.map((m) => (
          <label key={m.membershipKey}>
            <input type="checkbox" checked={checked.includes(m.membershipKey)}
              onChange={(ev) => setChecked(ev.target.checked ? [...checked, m.membershipKey] : checked.filter((k) => k !== m.membershipKey))} />
            {m.code} · {m.leader}
          </label>
        ))}
      </fieldset>
      <p className={styles.note}>Без отметок человек останется во всех прежних группах. Роли ведущего и соведущего сохранятся.</p>
      <ActionNoticeLine notice={act.notice} />
      <div className={styles.dialogFoot}>
        <Button disabled={act.pending} onClick={act.close}>{a.cancel}</Button>
        <Button variant="primary" disabled={act.pending} onClick={() => void act.approve(group, force, true, selected)}>
          {selected.length ? 'Подтвердить перевод' : 'Утвердить без выхода'}
        </Button>
      </div>
    </Modal>
  );
}

/** Окна поверх карточки: выбор группы, причина отказа, вопрос «нет мест». */
export function ActionDialogs({ r, act }: { r: RequestItem; act: RequestActionsState }) {
  const { dialog } = act;
  if (!dialog) return null;
  // Ошибка запроса показывается в окне, пока оно открыто: так не теряется введённое.
  const notice = <ActionNoticeLine notice={act.notice} />;

  if (dialog.kind === 'transfer') {
    return <ParticipationDialog key={r.id} act={act} r={r} group={dialog.group} force={dialog.force} />;
  }
  if (dialog.kind === 'pick') {
    return (
      <Modal title={a.pickTitle} onClose={act.close}>
        <GroupPicker
          r={r}
          pending={act.pending}
          notice={notice}
          onSubmit={(g) => void act.approve(g)}
          onChoose={(g) => void act.choose(g)}
          onCancel={act.close}
        />
      </Modal>
    );
  }
  if (dialog.kind === 'reject') {
    return (
      <Modal title={a.rejectTitle(dialog.group.code)} onClose={act.close}>
        <RejectForm
          pending={act.pending}
          notice={notice}
          onSubmit={(reason, comment) => void act.reject(dialog.group, reason, comment)}
          onCancel={act.close}
        />
      </Modal>
    );
  }
  if (dialog.kind === 'confirm') {
    const { group } = dialog;
    return (
      <Modal title={ru.requests.alt.confirmTitle} onClose={act.close}>
        <p>{ru.requests.alt.confirmQuestion(r.fio, group.code, group.leader)}</p>
        {notice}
        <div className={styles.dialogFoot}>
          <Button onClick={act.close}>{a.cancel}</Button>
          <Button variant="primary" disabled={act.pending} onClick={() => void act.approve(group)}>
            {ru.requests.alt.confirmYes}
          </Button>
        </div>
      </Modal>
    );
  }
  if (dialog.kind === 'strange') {
    const { group, force } = dialog;
    return (
      <Modal title={ru.strange.confirmTitle} onClose={act.close}>
        <p>{ru.strange.confirmText}</p>
        <p className={styles.note}>{ru.strange.confirmGroup(r.fio, group.code, group.leader)}</p>
        {notice}
        <div className={styles.dialogFoot}>
          <Button onClick={act.close}>{ru.strange.confirmCancel}</Button>
          <Button variant="primary" disabled={act.pending} onClick={() => void act.approve(group, force, true)}>
            {ru.strange.confirmYes}
          </Button>
        </div>
      </Modal>
    );
  }
  return (
    <Modal title={a.fullTitle} onClose={act.close}>
      <p>{a.fullQuestion}</p>
      {!!dialog.selected?.length && <p>Выход из групп · {dialog.selected.map((s) =>
        r.participations?.find((m) => m.membershipKey === s.membershipKey)?.code ?? 'состав изменился').join(', ')}</p>}
      {notice}
      <div className={styles.dialogFoot}>
        <Button onClick={act.close}>{a.cancel}</Button>
        {/* Про «странного человека» уже спросили: повторять вопрос из-за мест незачем. */}
        <Button variant="primary" disabled={act.pending} onClick={() => void act.approve(dialog.group, true, true, dialog.selected)}>
          {a.fullConfirm}
        </Button>
      </div>
    </Modal>
  );
}
