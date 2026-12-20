import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { stubFetchWithFixtures } from '../../../test/render';
import { fixtureItem, getsOf, json, ok, openCard, posts, viewWith } from '../requestsTestKit';

afterEach(() => vi.unstubAllGlobals());

const PHONE = '+7 921 555-00-11';
const hiddenTableFields = {
  source: 'Сайт церкви',
  ministry: 'Колизей 13:00',
  recommended: 'Ольга К.',
  recommendedAt: '2026-09-01',
  attendance: 'ходит',
};
const hiddenLabels = ['Источник', 'Служение', 'Рекомендованная группа', 'Дата рекомендации', 'Контроль посещения', 'Обучение'];

async function openEdit(id = 5, overrides: Record<string, () => Response | Promise<Response>> = {}) {
  const fetchMock = stubFetchWithFixtures({
    requests: () => json(viewWith(id, { phone: PHONE })),
    [`requests/${id}/edit`]: ok,
    ...overrides,
  });
  const card = await openCard(id);
  const user = userEvent.setup();
  // Карандаш — в шапке, справа от фамилии: искать кнопку в глубине карточки не нужно.
  await user.click(await within(within(card).getByRole('banner')).findByRole('button', { name: /^Править данные: / }));
  const dialog = await screen.findByRole('dialog', { name: /^Правка данных: / });
  return { fetchMock, card, user, dialog };
}

describe('Карточка заявки: карандаш «Править данные» в шапке', () => {
  test('у закрытой заявки карандаша нет', async () => {
    stubFetchWithFixtures();
    const card = await openCard(10);
    await within(card).findByRole('heading', { name: 'Работа с заявкой' });
    expect(within(card).queryByRole('button', { name: /^Править данные/ })).not.toBeInTheDocument();
  });

  test('форма предзаполнена из заявки и содержит все поля человека, включая хобби, профессию и семейное положение', async () => {
    const r = fixtureItem(5);
    const { dialog } = await openEdit(5);
    expect(within(dialog).getByRole('textbox', { name: /^ФИО/ })).toHaveValue(r.fio);
    expect(within(dialog).getByRole('textbox', { name: 'Телефон' })).toHaveValue('+7 921 555 00 11');
    expect(within(dialog).getByRole('textbox', { name: 'Возраст' })).toHaveValue('46 и старше');
    expect(within(dialog).getByRole('textbox', { name: 'Район, метро, ориентир' })).toHaveValue('Ладожская');
    for (const name of ['Улица и дом', 'Удобные день и время', 'Хобби', 'Профессия']) {
      expect(within(dialog).getByRole('textbox', { name })).toBeInTheDocument();
    }
    // Семейное положение — выбор варианта, а не текст (миграция 070).
    expect(within(dialog).getByRole('combobox', { name: 'Семейное положение' })).toBeInTheDocument();
    expect(within(dialog).getByRole('textbox', { name: 'Комментарий' })).toHaveValue('Просила звонить после 18:00.');
    expect(within(dialog).getByText(/сохранятся и в регистрации, и во всех заявках/)).toBeInTheDocument();
  });

  test('поля человека идут в том же порядке, что в карточке человека', async () => {
    const labels = (root: HTMLElement) => within(root).getAllByRole('textbox').map((e) => e.getAttribute('aria-label') ?? (e.id ? document.querySelector(`label[for="${e.id}"]`)?.textContent : null));
    const { dialog } = await openEdit(5);
    const fromRequest = labels(dialog);
    expect(fromRequest.map((l) => l?.replace(/\s*\*$/, ''))).toEqual([
      'ФИО', 'Телефон', 'Возраст', 'Район, метро, ориентир', 'Улица и дом', 'Удобные день и время', 'Хобби', 'Профессия', 'Комментарий',
    ]);
    // Куда человек ходит, задаёт утверждение в группу: текстового двойника в форме нет.
    expect(within(dialog).queryByRole('textbox', { name: 'Ходит в группу' })).not.toBeInTheDocument();
  });

  test('карточка скрывает поля таблицы церкви, показывает текущую группу и раскрывает оба текста', async () => {
    const table = {
      ...hiddenTableFields, note: 'звонить вечером\nпосле работы', extra: 'из таблицы', finalGroup: 'Иван П.',
    };
    stubFetchWithFixtures({ requests: () => json(viewWith(5, { note: 'звонить вечером | из таблицы', table })) });
    const card = await openCard(5);
    const row = (label: string) => within(card).getByText(label, { selector: 'dt' }).nextElementSibling;
    expect(row('Ходит в группу')).toHaveTextContent('Иван П.');
    const summary = within(within(card).getByRole('banner')).getByText('Комментарий').closest('summary')!;
    const details = summary.closest('details')!;
    expect(details).not.toHaveAttribute('open');
    expect(summary).toHaveTextContent('звонить вечером после работы');
    const user = userEvent.setup();
    await user.click(summary);
    expect(details).toHaveAttribute('open');
    expect(details.querySelector('p')?.textContent).toBe('звонить вечером\nпосле работы\n\nиз таблицы');
    await user.click(summary);
    expect(details).not.toHaveAttribute('open');
    for (const label of [...hiddenLabels, 'Заметка', 'Дополнительно']) {
      expect(within(card).queryByText(label, { selector: 'dt' })).not.toBeInTheDocument();
    }
  });

  test('правка контактов не отправляет комментарий и скрытые поля', async () => {
    const table = {
      ...hiddenTableFields, note: 'звонить вечером', extra: 'из таблицы', finalGroup: null,
    };
    const { fetchMock, user, dialog } = await openEdit(5, {
      requests: () => json(viewWith(5, { phone: PHONE, note: 'звонить вечером | из таблицы', table })),
    });
    expect(within(dialog).getByRole('textbox', { name: 'Комментарий' })).toHaveValue('звонить вечером\n\nиз таблицы');
    expect(within(dialog).queryByRole('textbox', { name: 'Дополнительно' })).not.toBeInTheDocument();
    for (const label of hiddenLabels) {
      expect(within(dialog).queryByLabelText(label, { exact: true })).not.toBeInTheDocument();
    }
    await user.type(within(dialog).getByRole('textbox', { name: 'Хобби' }), 'вязание');
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(posts(fetchMock)[0]!.body).toEqual({ fields: { hobby: 'вязание' } });
  });

  test('правка общего комментария отправляет новый текст и исходные значения для проверки конфликта', async () => {
    const table = { ...fixtureItem(5).table, ...hiddenTableFields, note: 'старый комментарий', extra: 'старое дополнение' };
    const { fetchMock, user, dialog } = await openEdit(5, {
      requests: () => json(viewWith(5, { phone: PHONE, table })),
    });
    const input = within(dialog).getByRole('textbox', { name: 'Комментарий' });
    await user.type(input, '{End}!');
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(posts(fetchMock)[0]!.body).toEqual({
      fields: {},
      comment: { text: 'старый комментарий\n\nстарое дополнение!', original: { note: table.note, extra: table.extra } },
    });
  });

  test('семейное положение: варианты подписаны по полу, исходный текст — подсказкой и в форму не уходит', async () => {
    const { dialog } = await openEdit(5, {
      requests: () => json(viewWith(5, { phone: PHONE, gender: { value: 'ж', by: 'fio' }, family: 'замужем, двое детей', familyKind: 'married' })),
    });
    const select = within(dialog).getByRole('combobox', { name: 'Семейное положение' });
    expect(select).toHaveValue('married');
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['не указано', 'Не замужем', 'Замужем']);
    expect(select).toHaveAccessibleDescription(/Как написал человек: «замужем, двое детей»/);
  });

  test('пол неизвестен — обе формы через «/»', async () => {
    const { dialog } = await openEdit(5, {
      requests: () => json(viewWith(5, { phone: PHONE, gender: { value: null, by: null }, familyKind: null })),
    });
    const select = within(dialog).getByRole('combobox', { name: 'Семейное положение' });
    expect(select).toHaveValue('');
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['не указано', 'Холост / не замужем', 'Женат / замужем']);
  });

  test('транспорт из карточки можно изменить отдельно или очистить', async () => {
    const { fetchMock, user, dialog } = await openEdit(5, {
      requests: () => json(viewWith(5, { phone: PHONE, transport: 'walk' })),
    });
    const select = within(dialog).getByRole('combobox', { name: 'Транспорт' });
    expect(select).toHaveDisplayValue('Пешком');
    await user.selectOptions(select, '');
    expect(select).toHaveDisplayValue('не указано');
    await user.selectOptions(select, 'car');
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(posts(fetchMock)[0]!.body).toEqual({ fields: { transport: 'car' } });
  });

  test('пока ничего не изменено, «Сохранить» отключена', async () => {
    const { user, dialog } = await openEdit(5);
    expect(within(dialog).getByRole('button', { name: 'Сохранить' })).toBeDisabled();
    await user.type(within(dialog).getByRole('textbox', { name: 'Район, метро, ориентир' }), 'а');
    expect(within(dialog).getByRole('button', { name: 'Сохранить' })).toBeEnabled();
    await user.type(within(dialog).getByRole('textbox', { name: 'Район, метро, ориентир' }), '{Backspace}');
    expect(within(dialog).getByRole('button', { name: 'Сохранить' })).toBeDisabled();
  });

  test('уходят только изменённые поля, включая новые, в обёртке fields', async () => {
    const { fetchMock, user, dialog } = await openEdit(5);
    await user.type(within(dialog).getByRole('textbox', { name: 'Улица и дом' }), 'Коллонтай 5');
    await user.type(within(dialog).getByRole('textbox', { name: 'Удобные день и время' }), 'среда');
    await user.type(within(dialog).getByRole('textbox', { name: 'Хобби' }), 'вязание');
    await user.type(within(dialog).getByRole('textbox', { name: 'Профессия' }), 'врач');
    // Семейное положение — выбор (миграция 070): текст человека остаётся, уходит вариант.
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Семейное положение' }), 'married');
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(posts(fetchMock)[0]).toMatchObject({ path: 'requests/5/edit' });
    expect(posts(fetchMock)[0]!.body).toEqual({ fields: { address: 'Коллонтай 5', schedule: 'среда', hobby: 'вязание', profession: 'врач', familyKind: 'married' } });
  });

  test('после успеха окно закрывается, а заявки, «Сегодня», группы и люди перечитываются', async () => {
    const { fetchMock, user, dialog } = await openEdit(5);
    await user.type(within(dialog).getByRole('textbox', { name: 'Район, метро, ориентир' }), ' пр.');
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /^Правка данных: / })).not.toBeInTheDocument());
    await waitFor(() => expect(getsOf(fetchMock, 'requests')).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(getsOf(fetchMock, 'today')).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(getsOf(fetchMock, 'groups')).toBeGreaterThanOrEqual(2));
  });

  test('bad_request показывается текстом сервера, окно остаётся открытым с введённым', async () => {
    const { user, dialog } = await openEdit(5, {
      'requests/5/edit': () => json({ error: 'bad_request', message: 'Телефон не похож на номер.' }, 400),
    });
    const phone = within(dialog).getByRole('textbox', { name: 'Телефон' });
    await user.clear(phone);
    await user.type(phone, '12');
    await user.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Телефон не похож на номер.');
    expect(within(dialog).getByRole('textbox', { name: 'Телефон' })).toHaveValue('12');
  });

  test('ФИО нельзя очистить: «Сохранить» отключена', async () => {
    const { user, dialog } = await openEdit(5);
    await user.clear(within(dialog).getByRole('textbox', { name: /^ФИО/ }));
    expect(within(dialog).getByRole('button', { name: 'Сохранить' })).toBeDisabled();
  });

  test('«Отмена» закрывает окно, ничего не отправляя', async () => {
    const { fetchMock, user, dialog } = await openEdit(5);
    await user.type(within(dialog).getByRole('textbox', { name: 'Хобби' }), 'x');
    await user.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    expect(screen.queryByRole('dialog', { name: /^Правка данных: / })).not.toBeInTheDocument();
    expect(posts(fetchMock)).toHaveLength(0);
  });
});
