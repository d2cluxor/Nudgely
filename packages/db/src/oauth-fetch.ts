import { lookup as dnsLookup } from 'node:dns/promises';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { CIMD_MAX_BYTES, isCimdClientId, isPublicIpAddress } from '@nudgely/core';

/**
 * Fetches an OAuth Client ID Metadata Document (CIMD) with SSRF protection:
 *  - only https URLs on a host name (isCimdClientId: no IP literals, localhost, odd ports);
 *  - every address the name resolves to must be public (isPublicIpAddress), and the connection is
 *    pinned to the checked address, so a second DNS answer cannot point somewhere else (rebinding);
 *    TLS still checks the certificate for the host name;
 *  - no redirects, 5 s overall, at most 5 KB, JSON only, no cookies or credentials sent.
 */
export class CimdFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CimdFetchError';
  }
}

export interface CimdDocument {
  body: unknown;
  cacheControl: string | null;
}

export interface CimdTransportResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: Buffer;
}

/** One pinned GET. Separate so tests can replace the network. */
export type CimdTransport = (target: { url: URL; address: string; family: 4 | 6; timeoutMs: number; maxBytes: number }) => Promise<CimdTransportResponse>;

export interface CimdFetchOptions {
  resolve?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  transport?: CimdTransport;
  timeoutMs?: number;
  maxBytes?: number;
}

const defaultResolve = (host: string) => dnsLookup(host, { all: true, verbatim: true });

export const httpsTransport: CimdTransport = ({ url, address, family, timeoutMs, maxBytes }) =>
  new Promise((resolve, reject) => {
    const pinned: LookupFunction = (_host, opts, cb) => {
      if ((opts as { all?: boolean }).all) (cb as unknown as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [{ address, family }]);
      else cb(null, address, family);
    };
    const req = https.request(
      {
        protocol: 'https:',
        hostname: url.hostname,
        servername: url.hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': 'Nudgely-OAuth/1.0 (+client-metadata-fetch)' },
        lookup: pinned,
        agent: false,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          if (size > maxBytes) return;
          size += c.length;
          if (size > maxBytes) {
            reject(new CimdFetchError('The client metadata document is too large.'));
            res.destroy();
            req.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on('end', () =>
          size <= maxBytes &&
          resolve({
            status: res.statusCode ?? 0,
            headers: { 'content-type': res.headers['content-type'], 'cache-control': res.headers['cache-control'] },
            body: Buffer.concat(chunks),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new CimdFetchError('The client metadata document took too long.')));
    req.on('error', reject);
    req.end();
  });

export async function fetchClientMetadataDocument(clientId: string, opts: CimdFetchOptions = {}): Promise<CimdDocument> {
  if (!isCimdClientId(clientId)) throw new CimdFetchError('The client_id is not a usable https URL.');
  const url = new URL(clientId);
  const timeoutMs = opts.timeoutMs ?? 5000;
  const maxBytes = opts.maxBytes ?? CIMD_MAX_BYTES;
  const deadline = <T>(p: Promise<T>) =>
    Promise.race([
      p,
      new Promise<never>((_, reject) => setTimeout(() => reject(new CimdFetchError('The client metadata document took too long.')), timeoutMs).unref()),
    ]);

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await deadline((opts.resolve ?? defaultResolve)(url.hostname));
  } catch (err) {
    if (err instanceof CimdFetchError) throw err;
    throw new CimdFetchError('The app’s address could not be found.');
  }
  if (!addresses.length || addresses.some((a) => !isPublicIpAddress(a.address)))
    throw new CimdFetchError('The app’s address is not a public internet address.');
  const first = addresses[0]!;

  let res: CimdTransportResponse;
  try {
    res = await deadline((opts.transport ?? httpsTransport)({ url, address: first.address, family: first.family === 6 ? 6 : 4, timeoutMs, maxBytes }));
  } catch (err) {
    if (err instanceof CimdFetchError) throw err;
    throw new CimdFetchError('The client metadata document could not be fetched.');
  }
  if (res.status !== 200) throw new CimdFetchError(`The client metadata document answered ${res.status}.`);
  if (res.body.length > maxBytes) throw new CimdFetchError('The client metadata document is too large.');
  const type = (res.headers['content-type'] ?? '').toLowerCase();
  if (!/^application\/([a-z0-9.+-]*\+)?json\b/.test(type)) throw new CimdFetchError('The client metadata document is not JSON.');
  try {
    return { body: JSON.parse(res.body.toString('utf8')), cacheControl: res.headers['cache-control'] ?? null };
  } catch {
    throw new CimdFetchError('The client metadata document is not valid JSON.');
  }
}
