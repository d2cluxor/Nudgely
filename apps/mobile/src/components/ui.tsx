import type { ReactNode } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { initials } from '../format';
import { colors, radius, TOUCH } from '../theme';

type Variant = 'primary' | 'secondary' | 'danger' | 'ghost';

export function Button({
  title,
  onPress,
  variant = 'primary',
  loading = false,
  disabled = false,
  testID,
  style,
  small = false,
}: {
  title: string;
  onPress: () => void;
  variant?: Variant;
  loading?: boolean;
  disabled?: boolean;
  testID?: string;
  style?: StyleProp<ViewStyle>;
  small?: boolean;
}) {
  const v = VARIANTS[variant];
  const off = disabled || loading;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ disabled: off, busy: loading }}
      disabled={off}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        small && styles.buttonSmall,
        { backgroundColor: v.bg, borderColor: v.border },
        pressed && { opacity: 0.85 },
        off && { opacity: 0.55 },
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator color={v.fg} />
      ) : (
        <Text style={[styles.buttonText, small && styles.buttonTextSmall, { color: v.fg }]}>
          {title}
        </Text>
      )}
    </Pressable>
  );
}

const VARIANTS: Record<Variant, { bg: string; fg: string; border: string }> = {
  primary: { bg: colors.brand, fg: colors.white, border: colors.brand },
  secondary: { bg: colors.white, fg: colors.brand, border: colors.border },
  danger: { bg: colors.white, fg: colors.danger, border: '#f3c5c1' },
  ghost: { bg: 'transparent', fg: colors.brand, border: 'transparent' },
};

export function LoadingView({ label = 'Loading…' }: { label?: string }) {
  return (
    <View style={styles.center}>
      <ActivityIndicator size="large" color={colors.brand} />
      <Text style={styles.muted}>{label}</Text>
    </View>
  );
}

export function ErrorView({
  message,
  onRetry,
  children,
}: {
  message: string;
  onRetry?: () => void;
  children?: ReactNode;
}) {
  return (
    <View style={styles.center}>
      <Text style={styles.bigIcon}>{'⚠\uFE0E'}</Text>
      <Text style={styles.title}>Couldn&apos;t load this</Text>
      <Text style={styles.body}>{message}</Text>
      {onRetry ? <Button title="Try again" onPress={onRetry} style={styles.cta} /> : null}
      {children}
    </View>
  );
}

export function EmptyView({ icon, title, text }: { icon: string; title: string; text?: string }) {
  return (
    <View style={styles.center}>
      <Text style={styles.bigIcon}>{icon}</Text>
      <Text style={styles.title}>{title}</Text>
      {text ? <Text style={styles.body}>{text}</Text> : null}
    </View>
  );
}

export function Banner({ text, tone = 'warn' }: { text: string; tone?: 'warn' | 'error' }) {
  return (
    <View
      accessibilityRole="alert"
      style={[styles.banner, tone === 'error' ? styles.bannerError : styles.bannerWarn]}
    >
      <Text style={[styles.bannerText, tone === 'error' && { color: colors.danger }]}>{text}</Text>
    </View>
  );
}

const AVATAR_COLORS = ['#25a18e', '#7f66ff', '#e26a3d', '#1f7aec', '#c2477d', '#5e9c35', '#b0791c'];

export function Avatar({ name, size = 48 }: { name: string | null; size?: number }) {
  const label = initials(name);
  let h = 0;
  for (const ch of name ?? '') h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: AVATAR_COLORS[h % AVATAR_COLORS.length],
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Text style={{ color: colors.white, fontWeight: '700', fontSize: size * 0.36 }}>{label}</Text>
    </View>
  );
}

export function Chip({
  label,
  active,
  onPress,
  testID,
  count,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
  testID?: string;
  count?: number;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={[styles.chip, active && styles.chipActive]}
    >
      <Text style={[styles.chipText, active && styles.chipTextActive]}>
        {label}
        {count ? ` ${count}` : ''}
      </Text>
    </Pressable>
  );
}

export const styles = StyleSheet.create({
  button: {
    minHeight: TOUCH,
    borderRadius: radius.pill,
    paddingHorizontal: 22,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  buttonSmall: { minHeight: 40, paddingHorizontal: 14 },
  buttonText: { fontSize: 16, fontWeight: '600' },
  buttonTextSmall: { fontSize: 14 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32, gap: 8 },
  muted: { color: colors.muted, fontSize: 14, marginTop: 8 },
  bigIcon: { fontSize: 44, color: colors.muted, marginBottom: 4 },
  title: { fontSize: 18, fontWeight: '700', color: colors.text, textAlign: 'center' },
  body: { fontSize: 15, color: colors.muted, textAlign: 'center', lineHeight: 21 },
  cta: { marginTop: 16, alignSelf: 'stretch' },
  banner: { borderRadius: radius.sm, padding: 12, borderWidth: 1 },
  bannerWarn: { backgroundColor: colors.warnBg, borderColor: '#f6d7a7' },
  bannerError: { backgroundColor: '#fdecea', borderColor: '#f3c5c1' },
  bannerText: { color: colors.warnText, fontSize: 14, lineHeight: 20 },
  chip: {
    minHeight: 36,
    paddingHorizontal: 14,
    borderRadius: radius.pill,
    backgroundColor: colors.surface,
    justifyContent: 'center',
  },
  chipActive: { backgroundColor: '#d1f4cc' },
  chipText: { color: colors.muted, fontSize: 14, fontWeight: '600' },
  chipTextActive: { color: colors.brandDark },
});
