import dns, { type LookupAddress, type LookupAllOptions, type LookupOptions } from 'node:dns';
import net from 'node:net';
import { WebError } from '../../contract.js';

export type DnsLookupFn = (
  hostname: string,
  options: LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

const ipv4BlockList = new net.BlockList();
ipv4BlockList.addSubnet('0.0.0.0', 8, 'ipv4');
ipv4BlockList.addSubnet('10.0.0.0', 8, 'ipv4');
ipv4BlockList.addSubnet('100.64.0.0', 10, 'ipv4');
ipv4BlockList.addSubnet('127.0.0.0', 8, 'ipv4');
ipv4BlockList.addSubnet('169.254.0.0', 16, 'ipv4');
ipv4BlockList.addAddress('168.63.129.16', 'ipv4');
ipv4BlockList.addSubnet('172.16.0.0', 12, 'ipv4');
ipv4BlockList.addSubnet('192.0.0.0', 24, 'ipv4');
ipv4BlockList.addSubnet('192.0.2.0', 24, 'ipv4');
ipv4BlockList.addSubnet('192.88.99.0', 24, 'ipv4');
ipv4BlockList.addSubnet('192.168.0.0', 16, 'ipv4');
ipv4BlockList.addSubnet('198.18.0.0', 15, 'ipv4');
ipv4BlockList.addSubnet('198.51.100.0', 24, 'ipv4');
ipv4BlockList.addSubnet('203.0.113.0', 24, 'ipv4');
ipv4BlockList.addSubnet('224.0.0.0', 4, 'ipv4');
ipv4BlockList.addSubnet('240.0.0.0', 4, 'ipv4');

const ipv6BlockList = new net.BlockList();
ipv6BlockList.addSubnet('::', 96, 'ipv6');
ipv6BlockList.addSubnet('::ffff:0:0:0', 96, 'ipv6');
ipv6BlockList.addSubnet('64:ff9b::', 96, 'ipv6');
ipv6BlockList.addSubnet('64:ff9b:1::', 48, 'ipv6');
ipv6BlockList.addSubnet('100::', 64, 'ipv6');
ipv6BlockList.addSubnet('2001::', 32, 'ipv6');
ipv6BlockList.addSubnet('2001:db8::', 32, 'ipv6');
ipv6BlockList.addSubnet('2002::', 16, 'ipv6');
ipv6BlockList.addSubnet('fc00::', 7, 'ipv6');
ipv6BlockList.addSubnet('fe80::', 10, 'ipv6');
ipv6BlockList.addSubnet('fec0::', 10, 'ipv6');
ipv6BlockList.addSubnet('ff00::', 8, 'ipv6');

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

function extractMappedIpv4(ipv6: string): string | undefined {
  let canonical: string;
  try {
    canonical = new URL(`http://[${ipv6}]`).hostname.slice(1, -1).toLowerCase();
  } catch {
    return undefined;
  }

  const dotted = canonical.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted?.[1]) {
    return dotted[1];
  }

  const hex = canonical.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hex?.[1] || !hex[2]) {
    return undefined;
  }
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim();
  if (!ip || ip.includes('%')) {
    return true;
  }

  const family = net.isIP(ip);
  if (family === 4) {
    return ipv4BlockList.check(ip, 'ipv4');
  }
  if (family === 6) {
    const mappedIpv4 = extractMappedIpv4(ip);
    if (mappedIpv4) {
      return isBlockedIp(mappedIpv4);
    }
    return ipv6BlockList.check(ip, 'ipv6');
  }

  return true;
}

function normalizeHostname(rawHostname: string): string {
  const stripped = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
  return stripped.startsWith('[') && stripped.endsWith(']') ? stripped.slice(1, -1) : stripped;
}

export function assertSafeHostname(rawHostname: string): void {
  const host = normalizeHostname(rawHostname);
  if (!host) {
    throw new WebError('WEB_INVALID_URL', 'URL must include a hostname.');
  }
  if (host.includes('%')) {
    throw new WebError('WEB_BLOCKED_URL', `Blocked scoped address: ${host}`);
  }
  if (host === 'localhost' || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new WebError('WEB_BLOCKED_URL', `Access to local or internal host "${host}" is blocked.`);
  }
  if (net.isIP(host) !== 0 && isBlockedIp(host)) {
    throw new WebError(
      'WEB_BLOCKED_URL',
      `Access to private or non-public IP address "${host}" is blocked.`,
    );
  }
}

export function parseAndValidateUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new WebError('WEB_INVALID_URL', 'URL must be a non-empty string.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WebError('WEB_INVALID_URL', `Invalid URL: "${trimmed}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebError(
      'WEB_BLOCKED_URL',
      `Unsupported URL protocol "${parsed.protocol}"; only http: and https: are allowed.`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new WebError('WEB_BLOCKED_URL', 'URLs with embedded credentials are not allowed.');
  }

  assertSafeHostname(parsed.hostname);
  return parsed;
}

export type UndiciLookup = (
  hostname: string,
  options: LookupOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number,
  ) => void,
) => void;

export function createSafeLookup(resolver: DnsLookupFn = dns.lookup): UndiciLookup {
  return (hostname, options, callback) => {
    try {
      assertSafeHostname(hostname);
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)), '');
      return;
    }

    const lookupOptions: LookupAllOptions = {
      ...(options.family !== undefined ? { family: options.family } : {}),
      ...(options.hints !== undefined ? { hints: options.hints } : {}),
      ...(options.verbatim !== undefined ? { verbatim: options.verbatim } : {}),
      all: true,
    };

    resolver(hostname, lookupOptions, (err, addresses) => {
      if (err) {
        callback(err, '');
        return;
      }

      if (!Array.isArray(addresses) || addresses.length === 0) {
        callback(
          new WebError(
            'WEB_PROVIDER_ERROR',
            `DNS resolution returned no addresses for "${hostname}".`,
          ),
          '',
        );
        return;
      }

      for (const entry of addresses) {
        if (isBlockedIp(entry.address)) {
          callback(
            new WebError(
              'WEB_BLOCKED_URL',
              `Access to "${hostname}" was blocked because it resolved to a non-public IP address.`,
            ),
            '',
          );
          return;
        }
      }

      if (options.all) {
        callback(null, addresses);
        return;
      }

      const first = addresses[0];
      callback(null, first.address, first.family);
    });
  };
}
