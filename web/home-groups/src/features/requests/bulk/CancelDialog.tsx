import { useState } from 'react';
import type { BulkCancel, RequestItem } from '@contracts';
import { pluralForm } from '../../../entities/plural';
import { ru } from '../../../shared/i18n/ru';
import { Button, Modal } from '../../../shared/ui';
import styles from './Bulk.module.css';
import type { BulkState } from './useBulk';

const b = ru.requests.bulk;
const c = ru.requests.close;
type Reason = BulkCancel['reason'];
const reasons: readonly Reason[] = ['campaign_ended', 'declined', 'no_answer', 'duplicate', 'self_found', 'other'];

function eligible(r: RequestItem, through: string | null) {
  const p = r.cancelPreview;
  if (!p || r.bucket === 'done' || r.bucket === 'cancelled') return false;
  return through === null || (p.createdOn <= through && (!p.returnedOn || p.returnedOn <= through));
}

const dateLabel = (date: string) => date.split('-').reverse().join('.');

export function CancelDialog({ rows, bulk }: { rows: RequestItem[]; bulk: BulkState }) {
  const [reason, setReason] = useState<Reason | ''>('');
  const [name, setName] = useState('');
  const [through, setThrough] = useState('');
  const [comment, setComment] = useState('');
  const campaign = reason === 'campaign_ended';
  const campaignName = name.trim();
  const ready = reason && (campaign ? campaignName && /^\d{4}-\d{2}-\d{2}$/.test(through) : reason !== 'other' || comment.trim());
  const included = rows.filter((r) => eligible(r, campaign ? through : null));
  const n = included.length;
  const later = campaign && through ? rows.filter((r) => r.cancelPreview && r.cancelPreview.createdOn <= through &&
    r.cancelPreview.returnedOn && r.cancelPreview.returnedOn > through).length : 0;
  const count = `${n} ${pluralForm(n, ['заявку', 'заявки', 'заявок'])}`;

  function submit() {
    if (!ready || !reason || !n || bulk.running) return;
    const data: BulkCancel = reason === 'campaign_ended' ? { reason, campaignName, through }
      : { reason, ...(comment.trim() ? { comment: comment.trim() } : {}) };
    void bulk.confirm({
      action: 'cancel',
      ids: included.map((r) => r.id),
      versions: Object.fromEntries(included.map((r) => [r.id, r.cancelPreview!.version])),
      ...data,
    });
  }

  return (
    <Modal title={b.cancelTitle} onClose={bulk.cancel}>
      <div className={styles.cancelFields}>
        <label>
          {b.cancelReason}
          <select className={styles.select} value={reason} disabled={bulk.running}
            onChange={(e) => setReason(e.target.value as Reason)}>
            <option value="" disabled>{b.reasonPlaceholder}</option>
            {reasons.map((key) => (
              <option key={key} value={key}>{key === 'campaign_ended' ? b.campaignEnded : c.reasons[key]}</option>
            ))}
          </select>
        </label>
        {campaign ? (
          <>
            <label>
              {b.campaignName}
              <input className={styles.select} maxLength={160} value={name} disabled={bulk.running}
                onChange={(e) => setName(e.target.value)} />
            </label>
            <label>
              {b.through}
              <input className={styles.select} type="date" value={through} disabled={bulk.running}
                onChange={(e) => setThrough(e.target.value)} />
            </label>
            <p className={styles.hint}>{b.campaignHint}</p>
            {campaignName && <strong>{b.campaignNote(campaignName)}</strong>}
          </>
        ) : reason && (
          <label>
            {reason === 'other' ? c.commentRequired : c.commentOptional}
            <textarea className={styles.select} maxLength={500} rows={2} disabled={bulk.running} value={comment}
              onChange={(e) => setComment(e.target.value)} />
          </label>
        )}
        {(!campaign || through) && (
          <div aria-live="polite">
            <strong>{b.preview(n)}</strong>
            {rows.length > n && <p className={styles.hint}>{b.excluded(rows.length - n)}</p>}
            {later > 0 && <p className={styles.hint}>{b.later(later)}</p>}
            {n > 0 && <ul className={styles.preview}>
              {included.map((r) => (
                <li key={r.id}>
                  #{r.id} · {r.fio}
                  <small>{dateLabel(r.cancelPreview!.createdOn)} · {r.responsible || b.unassigned}</small>
                </li>
              ))}
            </ul>}
          </div>
        )}
        <p className={styles.confirmHint}>{b.previewHint}</p>
      </div>
      <div className={styles.dialogFoot}>
        <Button onClick={bulk.cancel} disabled={bulk.running}>{b.confirmCancel}</Button>
        <Button variant="primary" onClick={submit} disabled={!ready || !n || bulk.running}>
          {bulk.running ? b.working : b.cancelCount(count)}
        </Button>
      </div>
    </Modal>
  );
}
