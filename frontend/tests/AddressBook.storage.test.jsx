import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AddressBook } from '../src/components/AddressBook';
import { getContacts, deleteContact } from '../src/api/stellar.js';
import { ADDRESS_BOOK_KEY, SEARCH_HISTORY_KEY } from '../src/utils/addressBookStorage';

vi.mock('../src/api/stellar.js', () => ({
  getContacts: vi.fn(),
  createContact: vi.fn(),
  deleteContact: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key, opts) => (opts?.name ? `${key} ${opts.name}` : key) }),
}));

const alice = { id: '1', name: 'Alice', address: 'GALICE' };
const bob = { id: '2', name: 'Bob', address: 'GBOB' };

const stored = (key) => JSON.parse(localStorage.getItem(key));

async function openAndRemove(name) {
  fireEvent.click(screen.getByRole('button', { name: /addressBook\.title/ }));
  fireEvent.click(await screen.findByRole('button', { name: `addressBook.removeContact ${name}` }));
  fireEvent.click(screen.getByRole('button', { name: 'addressBook.confirmRemove' }));
}

describe('AddressBook – cache invalidation on delete (#1704)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    localStorage.setItem(ADDRESS_BOOK_KEY, JSON.stringify([alice, bob]));
    localStorage.setItem(
      SEARCH_HISTORY_KEY,
      JSON.stringify(['alice', 'GALICE', 'Bob', 'rent', 'Alice Springs']),
    );
  });

  it('purges the stored nickname, address and recent suggestions', async () => {
    getContacts.mockResolvedValue([alice, bob]);
    deleteContact.mockResolvedValue();
    render(<AddressBook />);
    await openAndRemove('Alice');

    await waitFor(() => expect(stored(ADDRESS_BOOK_KEY)).toEqual([bob]));
    expect(deleteContact).toHaveBeenCalledWith('1');
    expect(stored(SEARCH_HISTORY_KEY)).toEqual(['Bob', 'rent', 'Alice Springs']);
    expect(screen.queryByText('Alice')).not.toBeInTheDocument();
  });

  it('deletes locally stored contacts for good when signed out', async () => {
    getContacts.mockRejectedValue(new Error('401'));
    const { unmount } = render(<AddressBook />);
    await openAndRemove('Alice');
    await waitFor(() => expect(stored(ADDRESS_BOOK_KEY)).toEqual([bob]));
    expect(deleteContact).not.toHaveBeenCalled();

    unmount();
    render(<AddressBook />);
    fireEvent.click(screen.getByRole('button', { name: /addressBook\.title/ }));
    expect(await screen.findByText('Bob')).toBeInTheDocument();
    expect(screen.queryByText('Alice')).not.toBeInTheDocument();
  });

  it('keeps the caches when the backend delete fails', async () => {
    getContacts.mockResolvedValue([alice, bob]);
    deleteContact.mockRejectedValue(new Error('500'));
    render(<AddressBook />);
    await openAndRemove('Alice');

    await waitFor(() => expect(deleteContact).toHaveBeenCalled());
    expect(await screen.findByText('Alice')).toBeInTheDocument();
    expect(stored(ADDRESS_BOOK_KEY)).toEqual([alice, bob]);
    expect(stored(SEARCH_HISTORY_KEY)).toContain('alice');
  });
});
