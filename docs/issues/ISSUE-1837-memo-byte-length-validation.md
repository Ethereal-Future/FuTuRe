# ISSUE-1837: Validate memo length in bytes, not UTF-16 code units

**Area:** Backend · **Complexity:** Low
**File:** `backend/src/services/memoValidator.js`

## Summary

`memoValidator.js` enforces Stellar memo limits using `string.length`, which counts UTF-16 code units. Stellar enforces a 28-byte UTF-8 limit on memo text at the Horizon level. Emoji and non-Latin characters have a `.length` of 1 or 2 but encode to 3 or 4 bytes, so they pass client-side validation and then fail at Horizon with `tx_malformed`.

## Current behaviour

```js
// memoValidator.js (current)
if (value.length > 28) throw new Error('Memo too long');
```

A single emoji occupies 2 UTF-16 code units (`.length === 2`) but encodes to 4 UTF-8 bytes. Seven such emoji pass the current check (length 14) but encode to 28 bytes exactly — adding one more (length 16, 32 bytes) passes client validation and fails at the network.

## Remediation

Replace the `.length` check with a byte-length check using `Buffer.byteLength`:

```js
const MEMO_TEXT_MAX_BYTES = 28;
const MEMO_ID_MAX = BigInt('18446744073709551615'); // uint64
const MEMO_HASH_BYTES = 32;

function validateMemo(type, value) {
  switch (type) {
    case 'text': {
      const bytes = Buffer.byteLength(value, 'utf8');
      if (bytes > MEMO_TEXT_MAX_BYTES) {
        throw new Error(`Memo text exceeds ${MEMO_TEXT_MAX_BYTES} bytes (got ${bytes})`);
      }
      break;
    }
    case 'id': {
      const id = BigInt(value);
      if (id < 0n || id > MEMO_ID_MAX) {
        throw new Error('Memo ID must be a uint64');
      }
      break;
    }
    case 'hash':
    case 'return': {
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value, 'hex');
      if (buf.length !== MEMO_HASH_BYTES) {
        throw new Error(`Memo hash must be exactly ${MEMO_HASH_BYTES} bytes`);
      }
      break;
    }
  }
}
```

Error messages for `text` memos must report the actual byte count so the caller can display a useful message to the user.

## Acceptance criteria

- [ ] A memo text of exactly 28 UTF-8 bytes passes validation.
- [ ] A memo text of 29 UTF-8 bytes fails with an error that includes the byte count.
- [ ] An emoji-heavy memo that is ≤ 28 bytes passes; one that is 29 bytes fails.
- [ ] `memo id` and `memo hash` / `memo return` validations use their own correct limits, not the text byte limit.
- [ ] Tests cover: ASCII at the boundary, accented Latin characters (2 bytes each), and emoji (4 bytes each).
