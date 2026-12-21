import dns from 'node:dns';
import net from 'node:net';

function normalizeIp(input) {
  let value = String(input || '').trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) {
    value = value.slice(1, -1);
  }
  const zoneIndex = value.indexOf('%');
  if (zoneIndex !== -1) {
    value = value.slice(0, zoneIndex);
  }
  return value;
}

function parseIpv4(value) {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    octets.push(octet);
  }
  return octets;
}

function parseIpv6(value) {
  if (!value.includes(':')) return null;
  const doubleColon = value.indexOf('::');
  if (doubleColon !== -1 && value.indexOf('::', doubleColon + 2) !== -1) return null;

  let head;
  let tail;
  if (doubleColon === -1) {
    head = value.split(':');
    tail = [];
  } else {
    const headPart = value.slice(0, doubleColon);
    const tailPart = value.slice(doubleColon + 2);
    head = headPart ? headPart.split(':') : [];
    tail = tailPart ? tailPart.split(':') : [];
  }

  const expandGroups = (groups) => {
    const result = [];
    for (let i = 0; i < groups.length; i += 1) {
      const group = groups[i];
      if (group.includes('.')) {
        if (i !== groups.length - 1) return null;
        const octets = parseIpv4(group);
        if (!octets) return null;
        result.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
        result.push(parseInt(group, 16));
      }
    }
    return result;
  };

  const headGroups = expandGroups(head);
  const tailGroups = expandGroups(tail);
  if (!headGroups || !tailGroups) return null;

  const total = headGroups.length + tailGroups.length;
  if (doubleColon === -1) {
    if (total !== 8) return null;
    return [...headGroups, ...tailGroups];
  }
  if (total > 7) return null;
  const missing = 8 - total;
  return [...headGroups, ...new Array(missing).fill(0), ...tailGroups];
}

function ipv4FromGroups(groups, offset) {
  return `${groups[offset] >> 8}.${groups[offset] & 0xff}.${groups[offset + 1] >> 8}.${groups[offset + 1] & 0xff}`;
}

function isPrivateOrReservedIpv4(ip) {
  const octets = parseIpv4(ip);
  if (!octets) return true;
  const [a, b] = octets;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 0) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrReservedIpv6(groups) {
  const allZero = groups.every((group) => group === 0);
  if (allZero) return true;
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true;

  // IPv4-mapped ::ffff:0:0/96
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return isPrivateOrReservedIpv4(ipv4FromGroups(groups, 6));
  }
  // IPv4-compatible ::/96 (deprecated but still routable on some stacks)
  if (groups.slice(0, 6).every((group) => group === 0)) {
    return isPrivateOrReservedIpv4(ipv4FromGroups(groups, 6));
  }

  // Unique-local fc00::/7
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  // Site-local fec0::/10 (deprecated)
  if ((groups[0] & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((groups[0] & 0xff00) === 0xff00) return true;
  return false;
}

export function isPrivateOrReservedIp(ip) {
  const normalized = normalizeIp(ip);
  const type = net.isIP(normalized);
  if (type === 4) {
    return isPrivateOrReservedIpv4(normalized);
  }
  if (type === 6) {
    const groups = parseIpv6(normalized);
    if (!groups) return true;
    return isPrivateOrReservedIpv6(groups);
  }
  return true;
}

async function resolvePublicAddresses(hostname, lookup = dns.promises.lookup) {
  const normalizedHostname = normalizeIp(hostname);
  if (net.isIP(normalizedHostname)) {
    if (isPrivateOrReservedIp(normalizedHostname)) {
      const err = new Error('hostname resolves to a private, loopback, or link-local address');
      err.status = 400;
      throw err;
    }
    return [normalizedHostname];
  }

  const resolved = await lookup(normalizedHostname, { all: true, verbatim: true }).catch(() => null);
  if (!resolved || resolved.length === 0) {
    const err = new Error('hostname could not be resolved');
    err.status = 400;
    throw err;
  }
  const addresses = resolved.map((entry) => normalizeIp(entry.address));
  if (addresses.some(isPrivateOrReservedIp)) {
    const err = new Error('hostname resolves to a private, loopback, or link-local address');
    err.status = 400;
    throw err;
  }
  return addresses.sort();
}

export async function validatePublicHttpsUrl(
  value,
  { allowPath = true, allowQuery = true, lookup = dns.promises.lookup } = {},
) {
  let parsed;
  try {
    parsed = new URL(String(value || '').trim());
  } catch {
    const err = new Error('url must be a valid absolute URL');
    err.status = 400;
    throw err;
  }

  if (parsed.protocol !== 'https:') {
    const err = new Error('url must use https://');
    err.status = 400;
    throw err;
  }

  if (!allowPath && parsed.pathname && parsed.pathname !== '/') {
    const err = new Error('url must not include a path');
    err.status = 400;
    throw err;
  }
  if (!allowQuery && parsed.search) {
    const err = new Error('url must not include query parameters');
    err.status = 400;
    throw err;
  }

  const hostname = normalizeIp(parsed.hostname);
  const addresses = await resolvePublicAddresses(hostname, lookup);
  return {
    parsed,
    normalizedUrl: parsed.toString(),
    dnsPin: { hostname, addresses },
  };
}

export async function validatePublicDomain(domain, { lookup = dns.promises.lookup } = {}) {
  const cleanDomain = String(domain || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');

  if (!cleanDomain) {
    const err = new Error('domain is required');
    err.status = 400;
    throw err;
  }

  let parsed;
  try {
    parsed = new URL(`https://${cleanDomain}`);
  } catch {
    const err = new Error('domain must be a valid hostname');
    err.status = 400;
    throw err;
  }

  if (parsed.username || parsed.password) {
    const err = new Error('domain must not include credentials');
    err.status = 400;
    throw err;
  }
  if (net.isIP(parsed.hostname)) {
    const err = new Error('domain must not be an IP address');
    err.status = 400;
    throw err;
  }

  const hostname = normalizeIp(parsed.hostname);
  const addresses = await resolvePublicAddresses(hostname, lookup);
  return { hostname, dnsPin: { hostname, addresses } };
}

export async function assertDnsPin(dnsPin, { lookup = dns.promises.lookup } = {}) {
  if (!dnsPin?.hostname || !Array.isArray(dnsPin.addresses)) return;
  const latest = await resolvePublicAddresses(dnsPin.hostname, lookup);
  const pinned = dnsPin.addresses.map((address) => normalizeIp(address));
  if (
    latest.length !== pinned.length ||
    latest.some((address, index) => address !== pinned[index])
  ) {
    const err = new Error('hostname DNS changed during request validation');
    err.status = 400;
    throw err;
  }
}
