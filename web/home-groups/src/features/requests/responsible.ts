import type { FormMeta, RequestItem } from '@contracts';

export type Responsible = Pick<RequestItem, 'responsible' | 'responsibleId'>;

export function responsibleKey(name: string | null, id?: number | null): string {
  if (id != null) return 'coord:' + id;
  if (!name?.trim()) return '';
  return id === null ? 'legacy:' + name.trim() : name.trim();
}

export function responsibleLabel(key: string): string {
  if (key.startsWith('coord:')) return 'Координатор №' + key.slice(6);
  if (key.startsWith('legacy:')) return key.slice(7) + ' (без привязки)';
  return key;
}

export function choices(rows: readonly Responsible[]) {
  const byKey = new Map<string, {key:string; name:string; id?:number|null}>();
  for (const row of rows) {
    const key = responsibleKey(row.responsible, row.responsibleId);
    if (key) byKey.set(key, { key, name: row.responsible?.trim() || responsibleLabel(key), id: row.responsibleId });
  }
  const values = [...byKey.values()];
  return values.map(v => ({
    ...v,
    label: v.id === null ? responsibleLabel(v.key) :
      v.id && values.some(other => other.key !== v.key && other.name === v.name) ? v.name + ' · №' + v.id : v.name,
  })).sort((a,b) => a.label.localeCompare(b.label,'ru'));
}

export function assignmentChoices(meta?: FormMeta) {
  if (!meta?.coordinatorOptions) return (meta?.coordinators ?? []).map(name => ({ name, label: name, key: name, id: undefined }));
  return choices(meta.coordinatorOptions.map(c => ({responsible: c.name, responsibleId: c.id})));
}
