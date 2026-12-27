/**
 * Pairing input helpers. Copies of the pure helpers in @nudgely/core/mobile (kept in step by
 * pair.test.ts), so Metro never has to bundle a workspace package.
 */

export const PAIR_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const PAIR_CODE_LENGTH = 8;

/** "ab12-cd34" or "AB12CD34" → "AB12CD34"; null if it cannot be a code. Common misreads are fixed. */
export function normalizePairCode(raw: string): string | null {
  const s = raw.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length !== PAIR_CODE_LENGTH) return null;
  for (const ch of s) if (!PAIR_ALPHABET.includes(ch)) return null;
  return s;
}

/** "AB12CD34" → "AB12-CD34". */
export const formatPairCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

/** "app.nudgely.in" → "https://app.nudgely.in"; null when not usable. */
export function normalizeServerUrl(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  if (!/^[a-z]+:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash) return null;
  const local =
    /^(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(
      u.hostname,
    );
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
}

/** Reads a scanned QR code (or a pasted link). */
export function parsePairLink(text: string): { server: string; code: string } | null {
  let u: URL;
  try {
    u = new URL(text.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'nudgely:') return null;
  const code = normalizePairCode(u.searchParams.get('code') ?? '');
  const server = normalizeServerUrl(u.searchParams.get('server') ?? '');
  return code && server ? { server, code } : null;
}

/**
 * Formats the code box while typing: upper case, only code characters, a dash after four.
 * "ab12c" → "AB12-C". Common misreads (O, I, L) are fixed as you type.
 */
export function formatCodeInput(text: string): string {
  const clean = text
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .split('')
    .filter((ch) => PAIR_ALPHABET.includes(ch))
    .join('')
    .slice(0, PAIR_CODE_LENGTH);
  return clean.length > 4 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

export type PairInput =
  | { ok: true; server: string; code: string }
  | { ok: false; field: 'server' | 'code'; message: string };

/** Checks the typed form. A pasted nudgely://pair link in either box also works. */
export function parsePairInput(serverRaw: string, codeRaw: string): PairInput {
  const link = parsePairLink(codeRaw) ?? parsePairLink(serverRaw);
  if (link) return { ok: true, ...link };
  if (!serverRaw.trim()) {
    return {
      ok: false,
      field: 'server',
      message: 'Enter the server address shown on the web page.',
    };
  }
  const server = normalizeServerUrl(serverRaw);
  if (!server) {
    return {
      ok: false,
      field: 'server',
      message: 'This server address does not look right. It should look like app.nudgely.in',
    };
  }
  if (!codeRaw.trim()) {
    return {
      ok: false,
      field: 'code',
      message: 'Enter the 8-character code shown on the web page.',
    };
  }
  const code = normalizePairCode(codeRaw);
  if (!code) {
    return {
      ok: false,
      field: 'code',
      message: 'The code has 8 letters and numbers, like AB12-CD34. Please check it.',
    };
  }
  return { ok: true, server, code };
}

/**
 * True when a scanned or linked server differs from a server this phone already knows (the one it
 * is linked to, or the development default), so the confirm step can warn about phishing codes.
 */
export function isUnfamiliarServer(target: string, known: (string | null | undefined)[]): boolean {
  const t = normalizeServerUrl(target);
  return known.map((k) => (k ? normalizeServerUrl(k) : null)).some((k) => k !== null && k !== t);
}

/** "https://app.nudgely.in" → "app.nudgely.in" for display. */
export const serverLabel = (server: string) => server.replace(/^https?:\/\//, '');
