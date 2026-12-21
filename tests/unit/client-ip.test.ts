import { describe, expect, test } from 'vitest';
import { clientIpResolver, ipPrefix } from '../../src/http/client-ip.ts';

const resolve = clientIpResolver(['172.18.0.1/32', 'fd00::/8']);

describe('clientIpResolver', () => {
  test('uses CF-Connecting-IP from a trusted proxy', () => {
    expect(resolve('172.18.0.1', '203.0.113.7')).toEqual({
      ip: '203.0.113.7',
      ignoredHeader: false,
    });
    expect(resolve('::ffff:172.18.0.1', '203.0.113.7').ip).toBe('203.0.113.7');
    expect(resolve('fd00::5', '2001:db8::1').ip).toBe('2001:db8::1');
  });

  test('ignores the header from anyone else and says so', () => {
    expect(resolve('192.168.1.50', '203.0.113.7')).toEqual({
      ip: '192.168.1.50',
      ignoredHeader: true,
    });
  });

  test('falls back to the socket address when the header is missing or malformed', () => {
    expect(resolve('172.18.0.1', undefined).ip).toBe('172.18.0.1');
    expect(resolve('172.18.0.1', 'evil').ip).toBe('172.18.0.1');
    expect(resolve('172.18.0.1', ['203.0.113.7', '203.0.113.8']).ip).toBe('172.18.0.1');
  });
});

describe('ipPrefix', () => {
  test.each([
    ['203.0.113.77', '203.0.113.0/24'],
    ['::ffff:203.0.113.77', '203.0.113.0/24'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
  ])('%s belongs to %s', (ip, prefix) => {
    expect(ipPrefix(ip)).toBe(prefix);
  });
});
