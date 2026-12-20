// Текстовая проверка полноты адреса. Название без типа допустимо вместе с домом.
export function hasStreet(raw?: string): boolean {
  const s = raw?.trim().toLowerCase().replace(/ё/g, 'е') ?? '';
  if (!s || s.length > 200 || /[\r\n]/.test(s)) return false;
  const street = /(?:^|[\s,])(?:ул(?:ица)?|просп(?:ект)?|пр-т|пр-кт|пр|пер(?:еулок)?|бульвар|б-р|шоссе|ш|наб(?:ережная)?|проезд|пр-д|пл(?:ощадь)?|аллея|линия|дорога|тракт|тупик|спуск|вал)(?=\.|[\s,]|$)\.?/iu;
  const named = street.test(s);
  const rest = s.replace(street, ' ').trim();
  if (!/[а-яa-z]{2}/iu.test(rest) || /^(?:дом|д|нет|не знаю|не указано|центр)(?:[.,\s\d]*$)/iu.test(rest)) return false;
  if (named) return true;
  if (/(?:^|[\s,])(?:р-н|район|метро|м|ориентир|станция|ст|тц|жк|мкр|дом|город|г|спб|парк|площадка|центр)(?:[.\s,]|$)/iu.test(s.replace(/,?\s+дом\s+\d.*$/, ''))) return false;
  return /[а-яa-z][\s,]+(?:д(?:ом)?\.?\s*)?\d+/iu.test(s);
}
