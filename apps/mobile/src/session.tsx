import type { MobileBrand, MobileMe, MobilePairResponse } from '@nudgely/core/mobile';
import { router } from 'expo-router';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { api, errorText, setApiCredentials, setUnauthorizedHandler } from './api';
import { ApiError } from './errors';
import { getPushToken, pushSupported } from './push';
import {
  clearCredentials,
  getItem,
  KEYS,
  loadCredentials,
  saveCredentials,
  setItem,
  type Credentials,
} from './storage';

type Status = 'loading' | 'signedOut' | 'ready' | 'error';

interface SessionValue {
  status: Status;
  error: string | null;
  credentials: Credentials | null;
  me: MobileMe | null;
  /** The brand being worked on. */
  slug: string | null;
  brand: MobileBrand | null;
  completePairing: (server: string, res: MobilePairResponse) => Promise<void>;
  selectBrand: (slug: string) => Promise<void>;
  refreshMe: () => Promise<void>;
  /** Resolves false when the server could not be told (offline); local sign-out happens anyway. */
  signOut: () => Promise<boolean>;
}

const SessionContext = createContext<SessionValue | null>(null);

export function useSession(): SessionValue {
  const v = useContext(SessionContext);
  if (!v) throw new Error('useSession outside SessionProvider');
  return v;
}

/** Same as useSession, but for screens that only render once signed in with a brand. */
export function useBrand() {
  const s = useSession();
  return { ...s, slug: s.slug ?? '', canReply: s.brand?.canReply ?? false };
}

function pickBrand(me: MobileMe, stored: string | null): string | null {
  if (stored && me.brands.some((b) => b.slug === stored)) return stored;
  return me.brands.length === 1 ? me.brands[0]!.slug : null;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [error, setError] = useState<string | null>(null);
  const [credentials, setCredentials] = useState<Credentials | null>(null);
  const [me, setMe] = useState<MobileMe | null>(null);
  const [slug, setSlug] = useState<string | null>(null);
  const justPaired = useRef(false);

  const resetLocal = useCallback(async () => {
    setApiCredentials(null);
    await clearCredentials();
    setCredentials(null);
    setMe(null);
    setSlug(null);
    setError(null);
    setStatus('signedOut');
  }, []);

  // A 401 from any call: forget this phone's token and go back to Pair.
  useEffect(() => {
    let handling = false;
    setUnauthorizedHandler(() => {
      if (handling) return;
      handling = true;
      void resetLocal().then(() => {
        handling = false;
        router.replace('/pair');
      });
    });
    return () => setUnauthorizedHandler(null);
  }, [resetLocal]);

  const apply = useCallback((r: BootResult) => {
    if (r.kind === 'unauthorized') return; // the 401 handler resets
    if (r.kind === 'signedOut') {
      setStatus('signedOut');
      return;
    }
    setCredentials(r.creds);
    if (r.kind === 'error') {
      setError(r.error);
      setStatus('error');
      return;
    }
    setMe(r.me);
    setSlug(r.slug);
    setError(null);
    setStatus('ready');
  }, []);

  useEffect(() => {
    void boot().then(apply);
  }, [apply]);

  const completePairing = useCallback(async (server: string, res: MobilePairResponse) => {
    // Re-pairing while linked: sign the old link out first (best effort; offline is fine).
    const old = await loadCredentials();
    if (old && old.token !== res.token) {
      try {
        await api.revokeOld(old);
      } catch {
        // The old link expires on its own or can be removed from the web page.
      }
    }
    const creds = { server, token: res.token };
    await saveCredentials(creds);
    setApiCredentials(creds);
    setCredentials(creds);
    const { token: _token, ...rest } = res;
    setMe(rest);
    const only = res.brands.length === 1 ? res.brands[0]!.slug : null;
    if (only) await setItem(KEYS.brand, only);
    setSlug(only);
    setError(null);
    setStatus('ready');
    justPaired.current = true;
    if (only) void registerAfterPairing(only, justPaired);
  }, []);

  const selectBrand = useCallback(async (next: string) => {
    await setItem(KEYS.brand, next);
    setSlug(next);
    if (justPaired.current) void registerAfterPairing(next, justPaired);
  }, []);

  const refreshMe = useCallback(async () => {
    setStatus((s) => (s === 'error' ? 'loading' : s));
    apply(await boot());
  }, [apply]);

  const signOut = useCallback(async () => {
    let told = true;
    try {
      await api.signOut();
    } catch (e) {
      // Already invalid on the server counts as signed out.
      told = e instanceof ApiError && e.code === 'unauthorized';
    }
    await resetLocal();
    return told;
  }, [resetLocal]);

  const brand = useMemo(() => me?.brands.find((b) => b.slug === slug) ?? null, [me, slug]);

  const value = useMemo<SessionValue>(
    () => ({
      status,
      error,
      credentials,
      me,
      slug,
      brand,
      completePairing,
      selectBrand,
      refreshMe,
      signOut,
    }),
    [status, error, credentials, me, slug, brand, completePairing, selectBrand, refreshMe, signOut],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

type BootResult =
  | { kind: 'signedOut' }
  | { kind: 'unauthorized' }
  | { kind: 'error'; creds: Credentials; error: string }
  | { kind: 'ready'; creds: Credentials; me: MobileMe; slug: string | null };

/** Reads the saved token and asks the server who we are. */
async function boot(): Promise<BootResult> {
  const creds = await loadCredentials();
  if (!creds) return { kind: 'signedOut' };
  setApiCredentials(creds);
  try {
    const me = await api.me();
    const stored = await getItem(KEYS.brand);
    return { kind: 'ready', creds, me, slug: pickBrand(me, stored) };
  } catch (e) {
    if (e instanceof ApiError && e.code === 'unauthorized') return { kind: 'unauthorized' };
    return { kind: 'error', creds, error: errorText(e) };
  }
}

/** Right after linking: ask for notification permission once and turn them on for the brand. */
async function registerAfterPairing(slug: string, flag: { current: boolean }): Promise<void> {
  flag.current = false;
  if (!pushSupported) return;
  const res = await getPushToken(true);
  if (!res.ok) return;
  try {
    await api.pushOn(slug, res.token);
  } catch {
    // The Settings switch shows the real state; nothing to do here.
  }
}
