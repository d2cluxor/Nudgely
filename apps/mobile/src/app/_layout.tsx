import { Stack, router } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { routeForTarget, type NotificationTarget } from '../notify-route';
import { setupNotifications, useNotificationTaps } from '../push';
import { SessionProvider, useSession } from '../session';
import { colors } from '../theme';

/** Opens the chat from a tapped notification, switching brand first if needed. */
function NotificationTaps() {
  const { status, me, slug, selectBrand } = useSession();
  const onTap = useCallback(
    (t: NotificationTarget) => {
      if (!me?.brands.some((b) => b.slug === t.slug)) return;
      const go = () => router.push(routeForTarget(t));
      if (t.slug !== slug) void selectBrand(t.slug).then(go);
      else go();
    },
    [me, slug, selectBrand],
  );
  useNotificationTaps(onTap, status === 'ready');
  return null;
}

export default function RootLayout() {
  useEffect(() => {
    void setupNotifications().catch(() => undefined);
  }, []);

  return (
    <SafeAreaProvider>
      <SessionProvider>
        <StatusBar style="light" />
        <Stack
          screenOptions={{
            headerStyle: { backgroundColor: colors.brand },
            headerTintColor: colors.white,
            headerTitleStyle: { fontWeight: '600' },
            contentStyle: { backgroundColor: colors.bg },
          }}
        >
          <Stack.Screen name="index" options={{ headerShown: false }} />
          <Stack.Screen name="pair" options={{ headerShown: false }} />
          <Stack.Screen name="brands" options={{ title: 'Choose a brand' }} />
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen name="chat/[contactId]" options={{ title: '' }} />
        </Stack>
        <NotificationTaps />
      </SessionProvider>
    </SafeAreaProvider>
  );
}
