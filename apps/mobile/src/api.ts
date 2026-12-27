import Constants from 'expo-constants';
import type {
  MobileChat,
  MobileConversation,
  MobileFilter,
  MobileHome,
  MobileMe,
  MobileMember,
  MobilePairResponse,
  MobilePlatform,
  MobileSavedReply,
} from '@nudgely/core/mobile';
import { toApiError } from './errors';
import type { Credentials } from './storage';

export { ApiError, errorText } from './errors';

/** Called once when the server says the token is no longer valid (401). */
let onUnauthorized: (() => void) | null = null;
let credentials: Credentials | null = null;

export function setApiCredentials(c: Credentials | null): void {
  credentials = c;
}

export function setUnauthorizedHandler(fn: (() => void) | null): void {
  onUnauthorized = fn;
}

export const appVersion: string = Constants.expoConfig?.version ?? '1.0.0';

const TIMEOUT_MS = 20_000;

async function request<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  opts: { server?: string; auth?: boolean; creds?: Credentials; timeoutMs?: number } = {},
): Promise<T> {
  const auth = opts.auth ?? true;
  // Explicit credentials (an old session being revoked) never trigger the sign-out handler.
  const creds = opts.creds ?? credentials;
  const handle401 = auth && !opts.creds;
  const server = opts.server ?? creds?.server;
  if (!server || (auth && !creds)) {
    if (handle401) onUnauthorized?.();
    throw toApiError(401, null);
  }
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth && creds) headers.Authorization = `Bearer ${creds.token}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${server}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch {
    throw toApiError(0, null);
  } finally {
    clearTimeout(timer);
  }

  let data: unknown = null;
  const text = await res.text().catch(() => '');
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const err = toApiError(res.status, data);
    if (err.code === 'unauthorized' && handle401) onUnauthorized?.();
    throw err;
  }
  return data as T;
}

const w = (slug: string) => `/api/mobile/w/${encodeURIComponent(slug)}`;
const c = (slug: string, id: string) => `${w(slug)}/conversations/${encodeURIComponent(id)}`;

export const api = {
  pair: (
    server: string,
    body: { code: string; device: string; platform: MobilePlatform; appVersion: string },
  ) => request<MobilePairResponse>('POST', '/api/mobile/pair', body, { server, auth: false }),

  me: () => request<MobileMe>('GET', '/api/mobile/me'),
  signOut: () =>
    request<{ ok: true }>('DELETE', '/api/mobile/session', undefined, { timeoutMs: 8000 }),
  /** Signs out an older link of this phone (before re-pairing). Best effort, short timeout. */
  revokeOld: (creds: Credentials) =>
    request<{ ok: true }>('DELETE', '/api/mobile/session', undefined, { creds, timeoutMs: 4000 }),

  home: (slug: string) => request<MobileHome>('GET', `${w(slug)}/home`),

  conversations: (slug: string, filter: MobileFilter, q = '') => {
    const qs = new URLSearchParams({ filter });
    if (q.trim()) qs.set('q', q.trim());
    return request<{ conversations: MobileConversation[] }>(
      'GET',
      `${w(slug)}/conversations?${qs.toString()}`,
    );
  },

  chat: (slug: string, id: string, before?: string | null) =>
    request<MobileChat>(
      'GET',
      `${c(slug, id)}${before ? `?before=${encodeURIComponent(before)}` : ''}`,
    ),
  reply: (slug: string, id: string, text: string) =>
    request<{ ok: true; messageId: string }>('POST', `${c(slug, id)}/reply`, { text }),
  assign: (slug: string, id: string, userId: string | null) =>
    request<{ ok: true }>('POST', `${c(slug, id)}/assign`, { userId }),
  close: (slug: string, id: string, closed: boolean) =>
    request<{ ok: true }>('POST', `${c(slug, id)}/close`, { closed }),
  note: (slug: string, id: string, text: string) =>
    request<{ ok: true }>('POST', `${c(slug, id)}/notes`, { text }),

  savedReplies: (slug: string) =>
    request<{ replies: MobileSavedReply[] }>('GET', `${w(slug)}/saved-replies`),
  members: (slug: string) => request<{ members: MobileMember[] }>('GET', `${w(slug)}/members`),
  setAvailable: (slug: string, available: boolean) =>
    request<{ ok: true }>('POST', `${w(slug)}/availability`, { available }),

  pushStatus: (slug: string) => request<{ on: boolean }>('GET', `${w(slug)}/push`),
  pushOn: (slug: string, token: string) =>
    request<{ ok: true }>('PUT', `${w(slug)}/push`, { token }),
  pushOff: (slug: string) => request<{ ok: true }>('DELETE', `${w(slug)}/push`),
};
