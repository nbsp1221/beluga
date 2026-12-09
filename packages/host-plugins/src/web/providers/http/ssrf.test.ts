import { expect, test, vi } from 'vitest';
import { type DnsLookupFn, createSafeLookup, isBlockedIp, parseAndValidateUrl } from './ssrf.js';

test('blocks private, loopback, metadata, multicast, and mapped IPv6 addresses while allowing public IPs', () => {
  const blocked = [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '100.100.100.200',
    '127.0.0.1',
    '127.255.255.254',
    '168.63.129.16',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.10',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    '2002:7f00:0001::1',
    '64:ff9b::127.0.0.1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:168.63.129.16',
    '::ffff:169.254.169.254',
    '0:0:0:0:0:ffff:10.0.0.5',
    'not-an-ip',
  ];

  for (const ip of blocked) {
    expect(isBlockedIp(ip), `expected ${ip} to be blocked`).toBe(true);
  }

  const allowed = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'];
  for (const ip of allowed) {
    expect(isBlockedIp(ip), `expected ${ip} to be allowed`).toBe(false);
  }

  expect(isBlockedIp('::ffff:93.184.216.34')).toBe(false);
});

test('validates URLs and rejects non-HTTP schemes, embedded credentials, and local hosts', () => {
  expect(parseAndValidateUrl('https://docs.exa.ai/reference/search').href).toBe(
    'https://docs.exa.ai/reference/search',
  );
  expect(parseAndValidateUrl('http://93.184.216.34/page').href).toBe('http://93.184.216.34/page');

  expect(() => parseAndValidateUrl('')).toThrowError(/non-empty/);
  expect(() => parseAndValidateUrl('not a url')).toThrowError(/Invalid URL/);

  const blockedUrls = [
    'file:///etc/passwd',
    'ftp://example.com/file',
    'data:text/html,<h1>hi</h1>',
    'https://user:pass@example.com/',
    'http://localhost:8917/api/status',
    'http://localhost./',
    'http://sub.localhost/',
    'http://printer.local/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://127.0.0.1:8917/',
    'http://2130706433/',
    'http://0x7f000001/',
    'http://168.63.129.16/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]:8917/',
    'http://[::ffff:127.0.0.1]/',
  ];

  for (const url of blockedUrls) {
    expect(() => parseAndValidateUrl(url), `expected ${url} to be blocked`).toThrowError(
      expect.objectContaining({ code: 'WEB_BLOCKED_URL' }),
    );
  }
});

test('safeLookup blocks DNS resolution if any returned record is non-public', async () => {
  const mixedResolver = vi.fn<DnsLookupFn>((_host, _opts, cb) => {
    cb(null, [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]);
  });

  const lookup = createSafeLookup(mixedResolver);
  const error = await new Promise<Error | null>((resolve) => {
    lookup('rebind.example', { all: true }, (err) => resolve(err));
  });

  expect(error).toMatchObject({ code: 'WEB_BLOCKED_URL' });
});

test('safeLookup supports both all:true and single-address callback modes for public IPs', async () => {
  const publicResolver = vi.fn<DnsLookupFn>((_host, _opts, cb) => {
    cb(null, [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);
  });

  const lookup = createSafeLookup(publicResolver);

  const allResult = await new Promise<unknown>((resolve, reject) => {
    lookup('example.com', { all: true }, (err, addresses) => {
      if (err) {
        reject(err);
      } else {
        resolve(addresses);
      }
    });
  });
  expect(allResult).toEqual([
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
  ]);

  const singleResult = await new Promise<{ address: unknown; family: number | undefined }>(
    (resolve, reject) => {
      lookup('example.com', {}, (err, address, family) => {
        if (err) {
          reject(err);
        } else {
          resolve({ address, family });
        }
      });
    },
  );
  expect(singleResult).toEqual({ address: '93.184.216.34', family: 4 });
});
