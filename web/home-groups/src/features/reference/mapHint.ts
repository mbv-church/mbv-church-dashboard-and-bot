import type { GroupItem } from '@contracts';
import { displayAge } from '../../shared/AgeRangeField';

export function mapHint(g: GroupItem): string {
  const age = displayAge(g.ageText) || 'Возраст не указан';
  const composition = g.composition?.trim() || 'Состав не указан';
  return [g.code + ', ' + g.leader, age + ' · ' + composition, g.whenText || 'Расписание не указано'].join('\n');
}

// Яндекс отображает hintContent как HTML. Разрешаем только наши переносы строк.
export function mapHintHtml(g: GroupItem): string {
  return mapHint(g).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\n', '<br>');
}
