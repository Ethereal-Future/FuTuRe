# ISSUE-1835: Normalize IDN domains before federation lookups

**Area:** Backend & Security · **Complexity:** Medium
**File:** `backend/src/services/federation.js`

## Summary

`federation.js` resolves `user*domain` addresses and fetches `stellar.toml` from the domain component without normalizing it first. A Unicode domain is used as-is, which allows homograph attacks: a visually identical lookalike domain (e.g. `pаypal.com` with a Cyrillic `а`) returns a different federation record while appearing legitimate to the user.

## Current behaviour

The domain extracted from the federation address is passed directly to the HTTP client and DNS resolver. No punycode conversion or script-mixing check is performed.

## Problems

1. **Homograph attacks.** An attacker registers a domain whose Unicode rendering is indistinguishable from a legitimate one. The app resolves it and returns a different Stellar address without warning.
2. **Inconsistent lookup.** The same user address may resolve differently depending on whether the caller passes the Unicode or ASCII form of the domain, breaking caching and audit logs.

## Remediation

Normalize via the WHATWG URL parser before any network call:

```js
function normalizeDomain(domain) {
  // The WHATWG URL parser performs ToASCII (punycode) conversion.
  const url = new URL(`https://${domain}`);
  const ascii = url.hostname;
  if (ascii !== domain.toLowerCase()) {
    // Was Unicode; verify the resulting punycode is clean.
  }
  return ascii;
}
```

Additional checks to apply on the normalized value:

- **Mixed-script rejection.** Detect domains whose labels contain characters from more than one Unicode script (Latin + Cyrillic, Latin + Greek, etc.) and reject them with a validation error.
- **Disallowed code points.** Reject labels containing characters in Unicode categories that IDNA 2008 marks as disallowed or restricted.
- **Logging.** Log the original Unicode domain alongside the normalized ASCII form so that audit trails remain readable.

The federation lookup and `stellar.toml` fetch must both use the normalized ASCII domain.

## Acceptance criteria

- [ ] A homograph domain (e.g. a Cyrillic character substituted for a Latin one) is rejected with a clear validation error before any network call.
- [ ] A valid internationalized domain (e.g. `münchen.de`) is converted to its punycode form (`xn--mnchen-3ya.de`) and resolves correctly.
- [ ] The lookup URL and any log entries use the normalized ASCII form.
- [ ] Tests cover: a plain ASCII domain, a valid IDN domain, a confusable lookalike, and a mixed-script domain.
