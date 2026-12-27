import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

export interface BookStackResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}
export interface BookStackTransport {
  get(path: string, token: string, signal?: AbortSignal): Promise<BookStackResponse>;
}
export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number) as [number, number, number, number];
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0 || b === 2 || b === 88)) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0)
    );
  }
  // Conservative public IPv6 policy: fail closed on special-purpose and mapped ranges.
  return (
    isIP(address) === 6 &&
    /^[23]/i.test(address) &&
    !/^(2001|2002|3fff):/i.test(address) &&
    !/^2620:4f:8000:/i.test(address)
  );
}

/** A private source needs an operator-configured exact origin and exact addresses, never a request-level bypass. */
export function createBookStackTransport(options: {
  baseUrl: string;
  privateNetwork?: { exactOrigin: string; addresses: string[] };
  maxBytes?: number;
  timeoutMs?: number;
}): BookStackTransport {
  const base = new URL(options.baseUrl);
  if (base.username || base.password || base.search || base.hash || base.pathname !== '/')
    throw new Error('INVALID_SOURCE_ORIGIN');
  if (
    base.protocol !== 'https:' &&
    !(base.protocol === 'http:' && options.privateNetwork?.exactOrigin === base.origin)
  )
    throw new Error('HTTPS_REQUIRED');
  if (
    options.privateNetwork &&
    (options.privateNetwork.exactOrigin !== base.origin ||
      !options.privateNetwork.addresses.length ||
      options.privateNetwork.addresses.some((address) => !isIP(address)))
  )
    throw new Error('INVALID_PRIVATE_NETWORK_PATH');
  const maxBytes = Math.min(options.maxBytes ?? 24 * 1024 * 1024, 24 * 1024 * 1024);
  return {
    async get(path, token, signal) {
      if (!path.startsWith('/api/') || path.startsWith('//') || /[\r\n]/.test(path) || /[\r\n]/.test(token))
        throw new Error('INVALID_SOURCE_REQUEST');
      const target = new URL(path, base);
      if (target.origin !== base.origin) throw new Error('SOURCE_ORIGIN_CHANGED');
      const addresses = await lookup(target.hostname.replace(/^\[|\]$/g, ''), { all: true, verbatim: true });
      if (
        !addresses.length ||
        addresses.some((item) =>
          options.privateNetwork
            ? !options.privateNetwork.addresses.includes(item.address)
            : !isPublicAddress(item.address),
        )
      )
        throw new Error('SSRF_ADDRESS_DENIED');
      const pinned = addresses[0];
      if (!pinned) throw new Error('SSRF_ADDRESS_DENIED');
      return new Promise<BookStackResponse>((resolve, reject) => {
        const request = (target.protocol === 'https:' ? httpsRequest : httpRequest)(
          target,
          {
            method: 'GET',
            signal,
            headers: { Authorization: `Token ${token}`, Accept: 'application/json' },
            lookup: (_hostname, _options, callback) =>
              callback(null, [{ address: pinned.address, family: pinned.family }]),
          },
          (response) => {
            const chunks: Buffer[] = [];
            let bytes = 0;
            response.on('data', (chunk: Buffer) => {
              bytes += chunk.length;
              if (bytes > maxBytes) {
                reject(new Error('SOURCE_BODY_TOO_LARGE'));
                response.destroy();
                request.destroy();
              } else chunks.push(chunk);
            });
            response.on('error', reject);
            response.on('end', () => {
              if (bytes > maxBytes) return;
              const headers: Record<string, string> = {};
              for (const [key, value] of Object.entries(response.headers))
                if (typeof value === 'string') headers[key] = value;
              resolve({ status: response.statusCode ?? 502, headers, body: Buffer.concat(chunks) });
            });
          },
        );
        request.setTimeout(options.timeoutMs ?? 15_000, () => request.destroy(new Error('SOURCE_TIMEOUT')));
        request.on('error', reject);
        request.end();
      });
    },
  };
}
