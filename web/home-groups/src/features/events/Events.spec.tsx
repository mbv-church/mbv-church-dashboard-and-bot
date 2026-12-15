import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { App } from '../../app/App';
import { renderAt, stubFetchWithFixtures, currentSearch } from '../../test/render';
import { DEMO_CAMPAIGN, DEMO_EVENTS } from '../../fixtures/events';
const rights = { calendar: true, campaign: true, write: true };
afterEach(() => vi.unstubAllGlobals());
function start(url = '/?tab=events&eventSection=campaign', write = true) {
  const fetch = stubFetchWithFixtures({ me: () => new Response(JSON.stringify({ role: write ? 'super' : 'readonly', events: { ...rights, write } })) });
  renderAt(<App />, url); return fetch;
}
describe('Мероприятия: согласованный рабочий экран', () => {
  test('четыре раздела, без Команды и без рассылок на верхнем уровне', async () => {
    start();
    expect(await screen.findByRole('heading', { name: '40 дней молитвы' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Команда' })).not.toBeInTheDocument();
    const top = screen.getByRole('navigation', { name: 'Мероприятия' });
    expect(within(top).getAllByRole('button').map((b) => b.textContent)).toEqual(['Календарь','Кампании','Марафоны','Шаги']);
    const side = screen.getByRole('navigation', { name: 'Разделы кампании' });
    expect(within(side).getAllByRole('button').map((b) => b.textContent)).toEqual(['Календарь','Рассылки','Настройки']);
  });
  test('рассылки относятся к выбранной кампании и объясняют пустое состояние', async () => {
    const fetch = start(); const user = userEvent.setup();
    const side = await screen.findByRole('navigation', { name: 'Разделы кампании' });
    await user.click(within(side).getByRole('button', { name: 'Рассылки' }));
    expect(await screen.findByText('Рассылок пока нет')).toBeInTheDocument();
    expect(fetch.mock.calls.some(([url]) => String(url).includes('campaign=' + DEMO_CAMPAIGN.id))).toBe(true);
  });
  test('шаги вложены и переключаются без лишних работающих разделов', async () => {
    start(); const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Шаги' }));
    await user.click(screen.getByRole('button', { name: 'Шаг 3' }));
    expect(screen.getByRole('heading', { name: 'Шаг 3' })).toBeInTheDocument();
    expect(currentSearch().get('step')).toBe('3');
  });
  test('событие открывается отдельной панелью, календарь не становится редактором', async () => {
    start(); const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Общий молитвенный вечер/ }));
    const drawer = await screen.findByRole('dialog', { name: 'Событие календаря' });
    expect(within(drawer).getByText(/Большой зал/)).toBeInTheDocument();
    expect(within(drawer).getByRole('button', { name: 'Редактировать' })).toBeInTheDocument();
    expect(currentSearch().get('eventId')).toBe(DEMO_EVENTS[40]!.id);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Событие календаря' })).not.toBeInTheDocument();
  });
  test('создание кампании действительно открывает модальное окно', async () => {
    start(); const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Новая кампания/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Новая кампания' });
    expect(within(dialog).getByLabelText('Открытие записи')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Последний день программы, записи и выдачи наборов')).toHaveAttribute('readonly');
  });
  test('после новой кампании настройки не требуют архивировать текущую', async () => {
    start(); const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Новая кампания/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Новая кампания' });
    expect(await within(dialog).findByText('Подтверждаю архивирование')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await user.click(within(screen.getByRole('navigation', { name: 'Разделы кампании' })).getByRole('button', { name: 'Настройки' }));
    expect(await screen.findByRole('button', { name: 'Проверить изменения' })).toBeEnabled();
    expect(screen.queryByText('Подтверждаю архивирование')).not.toBeInTheDocument();
  });
  test('катализатор видит кампанию и рассылки, но не настройки и редактор', async () => {
    start(undefined, false); const user = userEvent.setup();
    const side = await screen.findByRole('navigation', { name: 'Разделы кампании' });
    expect(within(side).queryByRole('button', { name: 'Настройки' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Новая кампания/ })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: /Общий молитвенный вечер/ }));
    expect(within(await screen.findByRole('dialog', { name: 'Событие календаря' })).queryByRole('button', { name: 'Редактировать' })).not.toBeInTheDocument();
  });
});
