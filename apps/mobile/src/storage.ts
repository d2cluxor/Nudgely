import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

/**
 * Small key-value store: the phone's secure storage (Keychain / Keystore) on iOS and Android,
 * localStorage in a web browser (development and screenshots only).
 */
const web = Platform.OS === 'web';

function webStore(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export async function getItem(key: string): Promise<string | null> {
  if (web) return webStore()?.getItem(key) ?? null;
  try {
    return await SecureStore.getItemAsync(key);
  } catch {
    return null;
  }
}

export async function setItem(key: string, value: string): Promise<void> {
  if (web) {
    webStore()?.setItem(key, value);
    return;
  }
  await SecureStore.setItemAsync(key, value);
}

export async function removeItem(key: string): Promise<void> {
  if (web) {
    webStore()?.removeItem(key);
    return;
  }
  try {
    await SecureStore.deleteItemAsync(key);
  } catch {
    // Already gone.
  }
}

export const KEYS = {
  server: 'nudgely.server',
  token: 'nudgely.token',
  brand: 'nudgely.brand',
} as const;

export interface Credentials {
  server: string;
  token: string;
}

export async function loadCredentials(): Promise<Credentials | null> {
  const [server, token] = await Promise.all([getItem(KEYS.server), getItem(KEYS.token)]);
  return server && token ? { server, token } : null;
}

export async function saveCredentials(c: Credentials): Promise<void> {
  await setItem(KEYS.server, c.server);
  await setItem(KEYS.token, c.token);
}

export async function clearCredentials(): Promise<void> {
  await Promise.all([removeItem(KEYS.token), removeItem(KEYS.server), removeItem(KEYS.brand)]);
}
