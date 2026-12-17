/**
 * Regression coverage for #1703: pages must join up with no transaction skipped
 * or repeated. The fake API follows Horizon's contract: the cursor is the paging
 * token of the last record received, and the next page starts strictly after it.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MotionGlobalConfig } from 'framer-motion';
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';

vi.mock('../src/api/client.js', () => ({ default: { get: vi.fn(), post: vi.fn() } }));
vi.mock('../src/store/index.js', () => ({
  useAppState: () => ({ account: { publicKey: 'GTESTACCOUNT' } }),
}));
// jsdom has no layout, so the real virtual list would render no rows.
vi.mock('../src/components/VirtualList', () => ({
  InfiniteVirtualList: ({ items, hasMore, onLoadMore }) => (
    <div>
      {items.map((tx) => (
        <div key={tx.id} data-testid="tx">
          {tx.id}
        </div>
      ))}
      {hasMore && <button onClick={onLoadMore}>Load next page</button>}
    </div>
  ),
}));

import apiClient from '../src/api/client.js';
import { TransactionHistoryPage } from '../src/pages/TransactionHistoryPage';

const PAGE_SIZE = 20;

// Newest first; paging tokens are sparse, as they are on Horizon.
const makeLedger = (count) =>
  Array.from({ length: count }, (_, i) => ({
    id: `tx-${i}`,
    pagingToken: String((count - i) * 4096),
  }));

function serveLedger(ledger) {
  apiClient.get.mockImplementation(async (_url, { params }) => {
    const { limit, cursor } = params;
    const start = cursor ? ledger.findIndex((tx) => tx.pagingToken === cursor) + 1 : 0;
    const page = ledger.slice(start, start + limit);
    return {
      data: {
        records: page.map(({ id }) => ({ id })),
        nextCursor: page.length === limit ? page[page.length - 1].pagingToken : null,
      },
    };
  });
}

const renderedIds = () => screen.queryAllByTestId('tx').map((el) => el.textContent);

async function loadEverything() {
  render(<TransactionHistoryPage />);
  fireEvent.click(screen.getByRole('button', { name: 'Load transaction history' }));
  await screen.findByText('tx-0');

  let next = screen.queryByRole('button', { name: 'Load next page' });
  while (next) {
    const calls = apiClient.get.mock.calls.length;
    fireEvent.click(next);
    await waitFor(() => expect(apiClient.get).toHaveBeenCalledTimes(calls + 1));
    await waitFor(() => {
      const finished = screen.queryByText(/reached the end/i);
      expect(finished || renderedIds().length === (calls + 1) * PAGE_SIZE).toBeTruthy();
    });
    next = screen.queryByRole('button', { name: 'Load next page' });
  }
}

describe('TransactionHistoryPage pagination (#1703)', () => {
  beforeAll(() => {
    MotionGlobalConfig.skipAnimations = true;
  });

  afterAll(() => {
    MotionGlobalConfig.skipAnimations = false;
  });

  beforeEach(() => {
    apiClient.get.mockReset();
  });

  it.each([
    ['a partial last page', 53],
    ['a last page of one record', 41],
    ['an exact multiple of the page size', 40],
  ])('shows every transaction exactly once, in order, with %s', async (_name, count) => {
    const ledger = makeLedger(count);
    serveLedger(ledger);

    await loadEverything();

    expect(renderedIds()).toEqual(ledger.map((tx) => tx.id));
  });

  it('requests each page with the previous page’s paging token, unmodified', async () => {
    const ledger = makeLedger(53);
    serveLedger(ledger);

    await loadEverything();

    const params = apiClient.get.mock.calls.map(([, config]) => config.params);
    expect(params).toEqual([
      { limit: PAGE_SIZE },
      { limit: PAGE_SIZE, cursor: ledger[19].pagingToken },
      { limit: PAGE_SIZE, cursor: ledger[39].pagingToken },
    ]);
  });
});
