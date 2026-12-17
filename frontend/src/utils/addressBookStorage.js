/** Offline copy of the contact list: name (nickname) ↔ public key entries. */
export const ADDRESS_BOOK_KEY = 'stellar_address_book';
/** Recent searches, which also feed the search autocomplete suggestions. */
export const SEARCH_HISTORY_KEY = 'searchHistory';

function readList(key) {
  try {
    const parsed = JSON.parse(localStorage.getItem(key));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function filterList(key, keep) {
  const list = readList(key);
  const next = list.filter(keep);
  if (next.length === list.length) return;
  try {
    if (next.length > 0) localStorage.setItem(key, JSON.stringify(next));
    else localStorage.removeItem(key);
  } catch {
    // storage unavailable
  }
}

export function loadStoredContacts() {
  return readList(ADDRESS_BOOK_KEY).filter(
    (c) => typeof c?.name === 'string' && typeof c?.address === 'string',
  );
}

/** Remove every locally cached trace of a deleted contact. */
export function purgeContactFromStorage({ name, address }) {
  filterList(ADDRESS_BOOK_KEY, (c) => c?.address !== address);

  const deletedTerms = [name, address].map((term) => term.trim().toLowerCase());
  filterList(
    SEARCH_HISTORY_KEY,
    (term) => typeof term !== 'string' || !deletedTerms.includes(term.trim().toLowerCase()),
  );
}
