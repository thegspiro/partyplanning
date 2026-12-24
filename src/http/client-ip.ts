import { BlockList, isIP } from 'node:net';

export interface ClientIp {
  ip: string;
  /** True when CF-Connecting-IP was sent by an address that is not a trusted proxy. */
  ignoredHeader: boolean;
}

/** Finds the visitor's address. Only trusted proxies may name it in CF-Connecting-IP. */
export function clientIpResolver(trustedProxies: readonly string[]) {
  const trusted = new BlockList();
  for (const cidr of trustedProxies) {
    const [address = '', bits] = cidr.split('/');
    trusted.addSubnet(address, Number(bits), family(address));
  }

  return (peerAddress: string, header: string | string[] | undefined): ClientIp => {
    const peer = unmapped(peerAddress);
    if (header === undefined) return { ip: peer, ignoredHeader: false };
    if (!trusted.check(peer, family(peer))) return { ip: peer, ignoredHeader: true };
    const valid = typeof header === 'string' && isIP(header) !== 0;
    return { ip: valid ? unmapped(header) : peer, ignoredHeader: false };
  };
}

/** The visitor's network, /24 or /64, which is what gets stored and rate limited. */
export function ipPrefix(address: string): string {
  const ip = unmapped(address);
  if (isIP(ip) === 4) return `${ip.split('.').slice(0, 3).join('.')}.0/24`;
  const [head = '', tail = ''] = ip.split('::');
  const start = head === '' ? [] : head.split(':');
  const end = tail === '' ? [] : tail.split(':');
  const missing = Array.from({ length: Math.max(0, 8 - start.length - end.length) }, () => '0');
  return `${[...start, ...missing, ...end].slice(0, 4).join(':')}::/64`;
}

/** Node reports IPv4 clients of a dual-stack socket as ::ffff:1.2.3.4. */
function unmapped(address: string): string {
  return address.replace(/^::ffff:(?=\d+\.)/i, '');
}

function family(address: string): 'ipv4' | 'ipv6' {
  return isIP(address) === 6 ? 'ipv6' : 'ipv4';
}
