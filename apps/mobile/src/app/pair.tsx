import { router, useLocalSearchParams } from 'expo-router';
import * as Device from 'expo-device';
import { useRef, useState, type ComponentRef } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { MobilePlatform } from '@nudgely/core/mobile';
import { api, appVersion } from '../api';
import { Scanner } from '../components/Scanner';
import { Banner, Button } from '../components/ui';
import { ApiError } from '../errors';
import {
  formatCodeInput,
  isUnfamiliarServer,
  normalizePairCode,
  normalizeServerUrl,
  parsePairInput,
  parsePairLink,
  serverLabel,
} from '../pair';
import { useSession } from '../session';
import { colors, radius, TOUCH } from '../theme';

const isWeb = Platform.OS === 'web';
const platform: MobilePlatform =
  Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'web';

function pairErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 'unauthorized' || e.code === 'not_found') {
      return "This code didn't work. Codes last 5 minutes and work once. Get a new code on the web page and try again.";
    }
    if (e.code === 'network') {
      return "Can't reach this server. Check the address and your internet, then try again.";
    }
    return e.message;
  }
  return 'Something went wrong. Please try again.';
}

export default function Pair() {
  const params = useLocalSearchParams<{ server?: string; code?: string; signedOut?: string }>();
  const insets = useSafeAreaInsets();
  const { completePairing, credentials } = useSession();
  // A scanned QR code or an opened nudgely://pair link waits here until the user confirms.
  const [pending, setPending] = useState<{ server: string; code: string } | null>(() => {
    const srv = normalizeServerUrl(params.server ?? '');
    const c = normalizePairCode(params.code ?? '');
    return srv && c ? { server: srv, code: c } : null;
  });

  const [server, setServer] = useState(
    () => params.server ?? process.env.EXPO_PUBLIC_SERVER_URL ?? '',
  );
  const [code, setCode] = useState(() => formatCodeInput(params.code ?? ''));
  const [showForm, setShowForm] = useState(isWeb);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<{
    field: 'server' | 'code';
    message: string;
  } | null>(null);
  const codeRef = useRef<ComponentRef<typeof TextInput>>(null);

  async function link(target: { server: string; code: string }) {
    setBusy(true);
    setError(null);
    try {
      const res = await api.pair(target.server, {
        code: target.code,
        device: isWeb ? 'Web browser' : (Device.modelName ?? 'Phone'),
        platform,
        appVersion,
      });
      await completePairing(target.server, res);
      router.replace(res.brands.length === 1 ? '/home' : '/brands');
    } catch (e) {
      setError(pairErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  function submit() {
    const parsed = parsePairInput(server, code);
    if (!parsed.ok) {
      setFieldError({ field: parsed.field, message: parsed.message });
      return;
    }
    setFieldError(null);
    void link(parsed);
  }

  function onScan(text: string) {
    if (busy) return;
    const parsed = parsePairLink(text);
    if (!parsed) {
      setError('This QR code is not a Nudgely code. Scan the code on Settings → Phone app.');
      return;
    }
    setError(null);
    setPending(parsed);
  }

  const unfamiliar =
    pending !== null &&
    isUnfamiliarServer(pending.server, [credentials?.server, process.env.EXPO_PUBLIC_SERVER_URL]);

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: colors.bg }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        <View style={[styles.hero, { paddingTop: insets.top + 28 }]}>
          <View style={styles.logo}>
            <Text style={styles.logoText}>n</Text>
          </View>
          <Text style={styles.heroTitle}>Nudgely</Text>
          <Text style={styles.heroSub}>Your team inbox, in your pocket</Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.h1}>Link this phone</Text>
          <View style={styles.steps}>
            <Step n={1} text="On your computer, open Nudgely and sign in." />
            <Step n={2} text="Go to Settings → Phone app." />
            <Step
              n={3}
              text={
                isWeb
                  ? 'Type the server address and the 8-character code shown there.'
                  : 'Scan the QR code shown there, or type the code.'
              }
            />
          </View>

          {params.signedOut === 'offline' && !error ? (
            <Banner text="Signed out on this phone. If it was offline, also sign it out from Settings → Phone app on the web." />
          ) : null}
          {error ? <Banner tone="error" text={error} /> : null}

          {pending ? (
            <View style={styles.confirm} testID="pair-confirm-step">
              <Text style={styles.confirmLabel}>Link this phone to</Text>
              <Text style={styles.confirmHost} testID="pair-confirm-host">
                {serverLabel(pending.server)}?
              </Text>
              {unfamiliar ? (
                <Banner text="This is not the server you used before. Only continue if your team gave you this code." />
              ) : null}
              <Button
                title="Link phone"
                onPress={() => void link(pending)}
                loading={busy}
                testID="pair-confirm"
                style={{ alignSelf: 'stretch' }}
              />
              <Button
                title="Cancel"
                variant="ghost"
                disabled={busy}
                onPress={() => {
                  setPending(null);
                  setError(null);
                }}
                testID="pair-cancel"
              />
            </View>
          ) : !isWeb && !showForm ? (
            <View style={{ gap: 14 }}>
              <Scanner onScan={onScan} paused={busy} />
              {busy ? <Text style={styles.linking}>Linking your phone…</Text> : null}
              <Button
                title="Type the code instead"
                variant="secondary"
                onPress={() => setShowForm(true)}
                testID="pair-type-instead"
              />
            </View>
          ) : (
            <View style={{ gap: 6 }}>
              {isWeb ? (
                <Text style={styles.note}>
                  Scanning works in the phone app. Here, type the details instead.
                </Text>
              ) : null}
              <Text style={styles.label}>Server address</Text>
              <TextInput
                testID="pair-server"
                value={server}
                onChangeText={(t) => {
                  setServer(t);
                  if (fieldError?.field === 'server') setFieldError(null);
                }}
                placeholder="app.nudgely.in"
                placeholderTextColor="#9aa5ab"
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                inputMode="url"
                returnKeyType="next"
                onSubmitEditing={() => codeRef.current?.focus()}
                style={[styles.input, fieldError?.field === 'server' && styles.inputError]}
              />
              {fieldError?.field === 'server' ? (
                <Text style={styles.fieldError}>{fieldError.message}</Text>
              ) : null}

              <Text style={[styles.label, { marginTop: 10 }]}>Code</Text>
              <TextInput
                ref={codeRef}
                testID="pair-code"
                value={code}
                onChangeText={(t) => {
                  setCode(t.startsWith('nudgely:') ? t : formatCodeInput(t));
                  if (fieldError?.field === 'code') setFieldError(null);
                }}
                placeholder="XXXX-XXXX"
                placeholderTextColor="#9aa5ab"
                autoCapitalize="characters"
                autoCorrect={false}
                maxLength={code.startsWith('nudgely:') ? 500 : 9}
                returnKeyType="go"
                onSubmitEditing={submit}
                style={[
                  styles.input,
                  styles.codeInput,
                  fieldError?.field === 'code' && styles.inputError,
                ]}
              />
              {fieldError?.field === 'code' ? (
                <Text style={styles.fieldError}>{fieldError.message}</Text>
              ) : null}

              <Button
                title="Link phone"
                onPress={submit}
                loading={busy}
                testID="pair-submit"
                style={{ marginTop: 16 }}
              />
              {!isWeb ? (
                <Button
                  title="Scan the QR code instead"
                  variant="ghost"
                  onPress={() => setShowForm(false)}
                  testID="pair-scan-instead"
                />
              ) : null}
            </View>
          )}
        </View>

        <Text style={styles.footer}>
          {server.trim() && parsePairInput(server, 'AAAAAAAA').ok
            ? `Linking to ${serverLabel(server.trim())}. `
            : ''}
          Only people on your brand team can link a phone.
        </Text>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function Step({ n, text }: { n: number; text: string }) {
  return (
    <View style={styles.step}>
      <View style={styles.stepNum}>
        <Text style={styles.stepNumText}>{n}</Text>
      </View>
      <Text style={styles.stepText}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  hero: {
    backgroundColor: colors.brand,
    alignItems: 'center',
    paddingBottom: 56,
    paddingHorizontal: 24,
  },
  logo: {
    width: 64,
    height: 64,
    borderRadius: 20,
    backgroundColor: colors.white,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 10,
  },
  logoText: { color: colors.brand, fontSize: 38, fontWeight: '800', marginTop: -4 },
  heroTitle: { color: colors.white, fontSize: 26, fontWeight: '800' },
  heroSub: { color: '#d7f5ec', fontSize: 15, marginTop: 4 },
  card: {
    backgroundColor: colors.white,
    marginHorizontal: 16,
    marginTop: -36,
    borderRadius: radius.lg,
    padding: 20,
    gap: 16,
    shadowColor: '#000',
    shadowOpacity: 0.08,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 3,
  },
  h1: { fontSize: 21, fontWeight: '700', color: colors.text },
  steps: { gap: 10 },
  step: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
  stepNum: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: '#d1f4cc',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepNumText: { color: colors.brandDark, fontWeight: '700', fontSize: 14 },
  stepText: { flex: 1, color: colors.text, fontSize: 15, lineHeight: 22 },
  note: { color: colors.muted, fontSize: 14, marginBottom: 6 },
  label: { color: colors.text, fontWeight: '600', fontSize: 14 },
  input: {
    minHeight: TOUCH + 4,
    borderWidth: 1,
    borderColor: '#d1d7db',
    borderRadius: radius.md,
    paddingHorizontal: 14,
    fontSize: 17,
    color: colors.text,
    backgroundColor: colors.white,
  },
  codeInput: { fontSize: 22, letterSpacing: 4, fontWeight: '600', textAlign: 'center' },
  inputError: { borderColor: colors.danger },
  fieldError: { color: colors.danger, fontSize: 13, lineHeight: 18 },
  linking: { textAlign: 'center', color: colors.brand, fontWeight: '600' },
  confirm: { gap: 12, alignItems: 'center', paddingVertical: 8 },
  confirmLabel: { color: colors.muted, fontSize: 16 },
  confirmHost: {
    color: colors.text,
    fontSize: 26,
    fontWeight: '800',
    textAlign: 'center',
    marginBottom: 4,
  },
  footer: {
    color: colors.muted,
    fontSize: 13,
    textAlign: 'center',
    marginTop: 20,
    paddingHorizontal: 32,
    lineHeight: 19,
  },
});
