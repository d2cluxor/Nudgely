import type { MobileFilter, MobileHome } from '@nudgely/core/mobile';
import { router } from 'expo-router';
import { useCallback, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { api, errorText } from '../../api';
import { Banner, ErrorView, LoadingView } from '../../components/ui';
import { formatInr } from '../../format';
import { useFocusPolling } from '../../hooks';
import { useBrand } from '../../session';
import { colors, radius } from '../../theme';

function greeting(d = new Date()): string {
  const h = d.getHours();
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  return 'Good evening';
}

export default function Home() {
  const { slug, me } = useBrand();
  const [data, setData] = useState<MobileHome | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      const home = await api.home(slug);
      setData(home);
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, [slug]);

  useFocusPolling(() => void load(), 20_000);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  if (!data && error) return <ErrorView message={error} onRetry={() => void load()} />;
  if (!data) return <LoadingView />;

  const firstName = me?.user.name?.split(' ')[0];
  const openInbox = (filter: MobileFilter) =>
    router.navigate({ pathname: '/inbox', params: { filter } });

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface }}
      contentContainerStyle={styles.page}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[colors.brand]} />
      }
    >
      <View style={styles.hello}>
        <Text style={styles.helloText}>
          {greeting()}
          {firstName ? `, ${firstName}` : ''}
        </Text>
        <View style={[styles.pill, data.available ? styles.pillOn : styles.pillOff]}>
          <View
            style={[styles.dot, { backgroundColor: data.available ? colors.accent : '#aeb8be' }]}
          />
          <Text style={styles.pillText}>
            {data.available ? 'Taking chats' : 'Not taking chats'}
          </Text>
        </View>
      </View>

      {error ? <Banner text={`Showing older numbers. ${error}`} /> : null}

      <View style={styles.grid}>
        <CountCard
          testID="home-mine"
          label="Assigned to you"
          value={data.counts.mine}
          hint="Open your chats"
          highlight
          onPress={() => openInbox('mine')}
        />
        <CountCard
          testID="home-unassigned"
          label="Unassigned"
          value={data.counts.unassigned}
          hint="Pick one up"
          onPress={() => openInbox('unassigned')}
        />
        <CountCard
          testID="home-waiting"
          label="Waiting for a reply"
          value={data.counts.waiting}
          hint={data.counts.overdue ? `${data.counts.overdue} overdue` : 'All on time'}
          warn={data.counts.overdue > 0}
          onPress={() => openInbox('waiting')}
        />
        <CountCard
          testID="home-needs-human"
          label="Need a person"
          value={data.counts.needsHuman}
          hint="The assistant asked for help"
          warn={data.counts.needsHuman > 0}
          onPress={() => openInbox('all')}
        />
      </View>

      <Text style={styles.section}>Today</Text>
      <View style={styles.todayCard}>
        <Stat label="Messages in" value={String(data.today.received)} />
        <Stat label="Replies sent" value={String(data.today.replied)} />
        <Stat label="Orders" value={String(data.today.orders)} />
        <Stat label="Sales" value={formatInr(data.today.revenueInr)} />
      </View>
      <Text style={styles.foot}>Pull down to refresh. Numbers update every 20 seconds.</Text>
    </ScrollView>
  );
}

function CountCard(props: {
  testID: string;
  label: string;
  value: number;
  hint: string;
  onPress: () => void;
  highlight?: boolean;
  warn?: boolean;
}) {
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityLabel={`${props.label}: ${props.value}`}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.card,
        props.highlight && styles.cardHighlight,
        pressed && { opacity: 0.85 },
      ]}
    >
      <Text style={[styles.cardValue, props.highlight && { color: colors.white }]}>
        {props.value}
      </Text>
      <Text style={[styles.cardLabel, props.highlight && { color: colors.white }]}>
        {props.label}
      </Text>
      <Text
        style={[
          styles.cardHint,
          props.warn && { color: colors.danger },
          props.highlight && { color: '#d7f5ec' },
        ]}
      >
        {props.hint} ›
      </Text>
    </Pressable>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.stat}>
      <Text style={styles.statValue}>{value}</Text>
      <Text style={styles.statLabel}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { padding: 16, gap: 14, paddingBottom: 32 },
  hello: { gap: 8 },
  helloText: { fontSize: 22, fontWeight: '700', color: colors.text },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.pill,
  },
  pillOn: { backgroundColor: '#d1f4cc' },
  pillOff: { backgroundColor: '#e9edef' },
  pillText: { color: colors.text, fontSize: 13, fontWeight: '600' },
  dot: { width: 8, height: 8, borderRadius: 4 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  card: {
    flexBasis: '47%',
    flexGrow: 1,
    minHeight: 120,
    backgroundColor: colors.white,
    borderRadius: radius.lg,
    padding: 16,
    justifyContent: 'space-between',
  },
  cardHighlight: { backgroundColor: colors.brand },
  cardValue: { fontSize: 34, fontWeight: '800', color: colors.text },
  cardLabel: { fontSize: 15, fontWeight: '600', color: colors.text },
  cardHint: { fontSize: 13, color: colors.muted, marginTop: 4 },
  section: { fontSize: 17, fontWeight: '700', color: colors.text, marginTop: 6 },
  todayCard: {
    backgroundColor: colors.white,
    borderRadius: radius.lg,
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingVertical: 8,
  },
  stat: { flexBasis: '50%', padding: 14 },
  statValue: { fontSize: 22, fontWeight: '700', color: colors.text },
  statLabel: { fontSize: 13, color: colors.muted, marginTop: 2 },
  foot: { color: colors.muted, fontSize: 12, textAlign: 'center', marginTop: 8 },
});
