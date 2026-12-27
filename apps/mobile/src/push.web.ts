import type { NotificationTarget } from './notify-route';
import type { PushTokenResult } from './push';

/** Web build: no native push. */
export const pushSupported = false;

export async function setupNotifications(): Promise<void> {}

export async function getPushToken(_ask: boolean): Promise<PushTokenResult> {
  return { ok: false, message: 'Notifications work in the phone app.' };
}

export function useNotificationTaps(
  _onTap: (t: NotificationTarget) => void,
  _enabled: boolean,
): void {}
