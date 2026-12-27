import Constants from 'expo-constants';
import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import { useEffect, useRef } from 'react';
import { Platform } from 'react-native';
import { notificationTarget, type NotificationTarget } from './notify-route';

/** Native push (iOS and Android). The web build uses push.web.ts instead. */
export const pushSupported = true;

let configured = false;

/** Shows notifications while the app is open and creates the Android channels. Safe to call often. */
export async function setupNotifications(): Promise<void> {
  if (configured) return;
  configured = true;
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync('messages', {
      name: 'Messages',
      description: 'New customer messages and chats assigned to you',
      importance: Notifications.AndroidImportance.HIGH,
      vibrationPattern: [0, 250, 150, 250],
      lightColor: '#25d366',
    });
    await Notifications.setNotificationChannelAsync('calls', {
      name: 'Calls',
      description: 'Incoming WhatsApp calls',
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 500, 250, 500],
      lightColor: '#25d366',
    });
  }
}

export type PushTokenResult = { ok: true; token: string } | { ok: false; message: string };

/** Gets this phone's Expo push token, asking for permission when `ask` is true. */
export async function getPushToken(ask: boolean): Promise<PushTokenResult> {
  if (!Device.isDevice) {
    return { ok: false, message: 'Notifications need a real phone, not a simulator.' };
  }
  try {
    await setupNotifications();
    let { status } = await Notifications.getPermissionsAsync();
    if (status !== 'granted' && ask) {
      ({ status } = await Notifications.requestPermissionsAsync());
    }
    if (status !== 'granted') {
      return {
        ok: false,
        message: 'Notifications are off for Nudgely. Turn them on in your phone settings.',
      };
    }
    const extra = Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined;
    const projectId = extra?.eas?.projectId ?? Constants.easConfig?.projectId;
    const { data } = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : {});
    return { ok: true, token: data };
  } catch {
    return { ok: false, message: "Couldn't set up notifications on this phone. Please try again." };
  }
}

/** Calls `onTap` when the user taps a notification (also the one that opened the app). */
export function useNotificationTaps(
  onTap: (t: NotificationTarget) => void,
  enabled: boolean,
): void {
  const response = Notifications.useLastNotificationResponse();
  const handled = useRef<string | null>(null);
  const tapRef = useRef(onTap);
  useEffect(() => {
    tapRef.current = onTap;
  }, [onTap]);

  useEffect(() => {
    if (!enabled || !response) return;
    if (response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
    const id = response.notification.request.identifier;
    if (handled.current === id) return;
    handled.current = id;
    const target = notificationTarget(response.notification.request.content.data);
    if (target) tapRef.current(target);
    void Notifications.clearLastNotificationResponseAsync?.().catch(() => undefined);
  }, [response, enabled]);
}
