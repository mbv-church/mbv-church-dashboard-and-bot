export type Transport = 'walk' | 'transit' | 'car';
export const TRANSPORT_ERROR = 'Выберите способ передвижения из списка или оставьте поле пустым.';

export function parseTransport(value: unknown): Transport | null | undefined {
  const t = typeof value === 'string' ? value.trim() : value;
  if (t === null || t === '') return null;
  return t === 'walk' || t === 'transit' || t === 'car' ? t : undefined;
}
