import Constants from 'expo-constants';
import { router } from 'expo-router';
import { useCallback, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import { api, errorText } from '../../api';
import { Avatar, Banner, Button } from '../../components/ui';
import { useFocusPolling } from '../../hooks';
import { serverLabel } from '../../pair';
import { getPushToken, pushSupported } from '../../push';
import { useBrand } from '../../session';
import { colors, radius, TOUCH } from '../../theme';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const longDate = (iso: string) => {
  const d = new Date(iso);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
};

function confirm(title: string, message: string, ok: string): Promise<boolean> {
  if (Platform.OS === 'web') {
    return Promise.resolve(typeof window === 'undefined' ? true : window.confirm(message));
  }
  return new Promise((resolve) =>
    Alert.alert(title, message, [
      { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
      { text: ok, style: 'destructive', onPress: () => resolve(true) },
    ]),
  );
}

export default function Settings() {
  const { slug, me, brand, credentials, signOut } = useBrand();
  const [available, setAvailable] = useState<boolean | null>(null);
  const [pushOn, setPushOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<'available' | 'push' | 'signout' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pushNote, setPushNote] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      const [home, push] = await Promise.all([
        api.home(slug),
        pushSupported ? api.pushStatus(slug) : Promise.resolve({ on: false }),
      ]);
      setAvailable(home.available);
      setPushOn(push.on);
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, [slug]);

  useFocusPolling(() => void load(), 60_000);

  async function toggleAvailable(next: boolean) {
    setBusy('available');
    setAvailable(next);
    try {
      await api.setAvailable(slug, next);
      setError(null);
    } catch (e) {
      setAvailable(!next);
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  async function togglePush(next: boolean) {
    setBusy('push');
    setPushNote(null);
    try {
      if (next) {
        const t = await getPushToken(true);
        if (!t.ok) {
          setPushNote(t.message);
          return;
        }
        await api.pushOn(slug, t.token);
        setPushOn(true);
      } else {
        await api.pushOff(slug);
        setPushOn(false);
      }
      setError(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  async function onSignOut() {
    const ok = await confirm(
      'Sign out?',
      'This phone will stop getting chats and notifications. You can link it again any time.',
      'Sign out',
    );
    if (!ok) return;
    setBusy('signout');
    const told = await signOut();
    router.replace(told ? '/pair' : { pathname: '/pair', params: { signedOut: 'offline' } });
  }

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  const multipleBrands = (me?.brands.length ?? 0) > 1;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface }}
      contentContainerStyle={styles.page}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[colors.brand]} />
      }
    >
      <View style={styles.profile}>
        <Avatar name={me?.user.name ?? me?.user.email ?? null} size={56} />
        <View style={{ flex: 1 }}>
          <Text style={styles.name}>{me?.user.name ?? 'You'}</Text>
          <Text style={styles.sub}>{me?.user.email}</Text>
        </View>
      </View>

      {error ? <Banner tone="error" text={error} /> : null}

      <Section title={brand?.name ?? 'Brand'}>
        <Row
          title="Taking chats"
          text="When on, new chats can be assigned to you."
          right={
            <View testID="settings-available" style={styles.switchBox}>
              {available === null ? (
                <ActivityIndicator color={colors.brand} />
              ) : (
                <Switch
                  testID="settings-available-switch"
                  value={available}
                  onValueChange={(v) => void toggleAvailable(v)}
                  disabled={busy === 'available'}
                  trackColor={{ true: '#7fd8a8', false: '#cfd6da' }}
                  thumbColor={available ? colors.brand : '#f4f4f4'}
                  accessibilityLabel="Taking chats"
                />
              )}
            </View>
          }
        />
        <Divider />
        <Row
          title="Notifications"
          text={
            pushSupported
              ? 'New messages and chats assigned to you, for this brand.'
              : 'Notifications work in the phone app.'
          }
          right={
            <View testID="settings-push" style={styles.switchBox}>
              {pushSupported && pushOn === null ? (
                <ActivityIndicator color={colors.brand} />
              ) : (
                <Switch
                  testID="settings-push-switch"
                  value={pushSupported ? Boolean(pushOn) : false}
                  onValueChange={(v) => void togglePush(v)}
                  disabled={!pushSupported || busy === 'push'}
                  trackColor={{ true: '#7fd8a8', false: '#cfd6da' }}
                  thumbColor={pushOn ? colors.brand : '#f4f4f4'}
                  accessibilityLabel="Notifications"
                />
              )}
            </View>
          }
        />
        {pushNote ? (
          <View style={{ paddingHorizontal: 16, paddingBottom: 12 }}>
            <Banner text={pushNote} />
          </View>
        ) : null}
        {multipleBrands ? (
          <>
            <Divider />
            <View style={{ padding: 12 }}>
              <Button
                title="Switch brand"
                variant="secondary"
                onPress={() => router.push('/brands')}
                testID="settings-switch-brand"
              />
            </View>
          </>
        ) : null}
      </Section>

      <Section title="This phone">
        <Info label="Linked to" value={credentials ? serverLabel(credentials.server) : '-'} />
        <Divider />
        <Info label="Device" value={me?.session.device ?? '-'} />
        <Divider />
        <Info
          label="Link again by"
          value={me?.session.expiresAt ? longDate(me.session.expiresAt) : '-'}
        />
        <Divider />
        <Info label="Your role" value={brand ? capitalise(brand.role) : '-'} />
      </Section>

      <Button
        title="Sign out of this phone"
        variant="danger"
        onPress={() => void onSignOut()}
        loading={busy === 'signout'}
        testID="settings-signout"
      />
      <Text style={styles.version}>
        Nudgely {Constants.expoConfig?.version ?? ''} · Remove phones any time on the web, in
        Settings → Phone app.
      </Text>
    </ScrollView>
  );
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={{ gap: 6 }}>
      <Text style={styles.sectionTitle}>{title}</Text>
      <View style={styles.card}>{children}</View>
    </View>
  );
}

function Row({ title, text, right }: { title: string; text: string; right: ReactNode }) {
  return (
    <View style={styles.row}>
      <View style={{ flex: 1 }}>
        <Text style={styles.rowTitle}>{title}</Text>
        <Text style={styles.rowText}>{text}</Text>
      </View>
      {right}
    </View>
  );
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.info}>
      <Text style={styles.infoLabel}>{label}</Text>
      <Text style={styles.infoValue} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

const Divider = () => <View style={styles.divider} />;

const styles = StyleSheet.create({
  page: { padding: 16, gap: 18, paddingBottom: 40 },
  profile: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  name: { fontSize: 19, fontWeight: '700', color: colors.text },
  sub: { fontSize: 14, color: colors.muted, marginTop: 2 },
  sectionTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.muted,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginLeft: 4,
  },
  card: { backgroundColor: colors.white, borderRadius: radius.lg, overflow: 'hidden' },
  row: {
    minHeight: TOUCH + 20,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  rowTitle: { fontSize: 16, fontWeight: '600', color: colors.text },
  rowText: { fontSize: 13, color: colors.muted, marginTop: 2, lineHeight: 18 },
  info: {
    minHeight: TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 16,
  },
  infoLabel: { fontSize: 15, color: colors.muted },
  infoValue: { fontSize: 15, color: colors.text, fontWeight: '500', flexShrink: 1 },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginLeft: 16 },
  switchBox: { minWidth: 52, minHeight: 32, alignItems: 'center', justifyContent: 'center' },
  version: { textAlign: 'center', color: colors.muted, fontSize: 12, lineHeight: 18 },
});
