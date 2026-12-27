import { Redirect, router } from 'expo-router';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { useSession } from '../session';
import { colors } from '../theme';
import { Button, ErrorView, LoadingView } from './ui';

/**
 * Renders children only when the phone is linked and a brand is chosen; otherwise shows the
 * loading/error state or sends the user to Pair or the brand picker.
 */
export function Guard({
  children,
  needBrand = true,
}: {
  children: ReactNode;
  needBrand?: boolean;
}) {
  const s = useSession();
  if (s.status === 'loading') {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg }}>
        <LoadingView label="Opening Nudgely…" />
      </View>
    );
  }
  if (s.status === 'signedOut') return <Redirect href="/pair" />;
  if (s.status === 'error') {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg }}>
        <ErrorView message={s.error ?? 'Please try again.'} onRetry={() => void s.refreshMe()}>
          <Button
            title="Sign out of this phone"
            variant="ghost"
            onPress={() =>
              void s
                .signOut()
                .then((told) =>
                  router.replace(
                    told ? '/pair' : { pathname: '/pair', params: { signedOut: 'offline' } },
                  ),
                )
            }
            testID="error-signout"
          />
        </ErrorView>
      </View>
    );
  }
  if (needBrand && !s.slug) return <Redirect href="/brands" />;
  return <>{children}</>;
}
