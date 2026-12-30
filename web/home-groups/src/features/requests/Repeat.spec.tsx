import { within } from '@testing-library/react';
import { afterEach, test, expect, vi } from 'vitest';
import { stubFetchWithFixtures } from '../../test/render';
import { fixtureItem, json, openCard, viewWith } from './requestsTestKit';

afterEach(() => vi.unstubAllGlobals());

test('карточка повторного подбора показывает только прежние обращения того же человека', async () => {
  const data = viewWith(2, { appealNumber: 2, personKey: fixtureItem(1).personKey });
  stubFetchWithFixtures({ requests: () => json(data) });
  const card = within(await openCard(2));
  expect(card.getByText('Повторное обращение · № 2')).toBeInTheDocument();
  expect(card.getByText(/Заявка № 1 ·/)).toBeInTheDocument();
  expect(card.queryByText(/Заявка № 3 ·/)).not.toBeInTheDocument();
});
