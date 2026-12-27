import type { MobileConversation, MobileFilter } from '@nudgely/core/mobile';
import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { api, errorText } from '../../api';
import { Avatar, Banner, Chip, EmptyView, ErrorView, LoadingView } from '../../components/ui';
import { formatListTime } from '../../format';
import { useDebounced, useFocusPolling } from '../../hooks';
import { useBrand } from '../../session';
import { colors, radius } from '../../theme';

const FILTERS: { key: MobileFilter; label: string }[] = [
  { key: 'mine', label: 'Mine' },
  { key: 'unassigned', label: 'Unassigned' },
  { key: 'waiting', label: 'Waiting' },
  { key: 'all', label: 'All' },
  { key: 'closed', label: 'Closed' },
];

const EMPTY: Record<MobileFilter, { icon: string; title: string; text: string }> = {
  mine: {
    icon: '🎉',
    title: 'Nothing assigned to you',
    text: 'Chats assigned to you show up here. Check Unassigned to pick one up.',
  },
  unassigned: {
    icon: '👍',
    title: 'All chats are picked up',
    text: 'Nobody is waiting for a teammate.',
  },
  waiting: { icon: '✅', title: 'No one is waiting', text: 'Every customer has a reply.' },
  all: {
    icon: '💬',
    title: 'No chats yet',
    text: 'When customers message you, they show up here.',
  },
  closed: { icon: '🗂\uFE0F', title: 'No closed chats', text: 'Chats you close show up here.' },
};

const isFilter = (v: unknown): v is MobileFilter => FILTERS.some((f) => f.key === v);

export default function Inbox() {
  const { slug } = useBrand();
  const params = useLocalSearchParams<{ filter?: string }>();
  // The filter lives in the route (/inbox?filter=mine) so the Home cards can open it.
  const filter: MobileFilter = isFilter(params.filter) ? params.filter : 'mine';
  const setFilter = (f: MobileFilter) => router.setParams({ filter: f });
  const [search, setSearch] = useState('');
  const q = useDebounced(search, 400);
  const [items, setItems] = useState<MobileConversation[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const requestId = useRef(0);

  // Show the spinner again when the filter or search changes.
  const key = `${slug}|${filter}|${q}`;
  const [shownKey, setShownKey] = useState(key);
  if (shownKey !== key) {
    setShownKey(key);
    setItems(null);
  }

  const load = useCallback(() => {
    const id = ++requestId.current;
    return api.conversations(slug, filter, q).then(
      (res) => {
        if (id !== requestId.current) return; // a newer filter or search won
        setItems(res.conversations);
        setError(null);
      },
      (e: unknown) => {
        if (id === requestId.current) setError(errorText(e));
      },
    );
  }, [slug, filter, q]);

  useEffect(() => {
    void load();
  }, [load]);

  useFocusPolling(() => void load(), 20_000);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={styles.top}>
        <View style={styles.searchBox}>
          <Text style={styles.searchIcon}>{'⌕'}</Text>
          <TextInput
            testID="inbox-search"
            value={search}
            onChangeText={setSearch}
            placeholder="Search name or phone"
            placeholderTextColor="#8696a0"
            autoCorrect={false}
            returnKeyType="search"
            style={styles.searchInput}
            clearButtonMode="while-editing"
          />
        </View>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chips}
          keyboardShouldPersistTaps="handled"
        >
          {FILTERS.map((f) => (
            <Chip
              key={f.key}
              testID={`inbox-filter-${f.key}`}
              label={f.label}
              active={filter === f.key}
              onPress={() => setFilter(f.key)}
            />
          ))}
        </ScrollView>
      </View>

      {items === null && error ? (
        <ErrorView message={error} onRetry={() => void load()} />
      ) : items === null ? (
        <LoadingView label="Loading chats…" />
      ) : (
        <FlatList
          data={items}
          keyExtractor={(c) => c.contactId}
          renderItem={({ item }) => <Row c={item} />}
          ItemSeparatorComponent={() => <View style={styles.sep} />}
          ListHeaderComponent={
            error ? (
              <View style={{ padding: 12 }}>
                <Banner text={error} />
              </View>
            ) : undefined
          }
          ListEmptyComponent={
            q.trim() ? (
              <EmptyView
                icon={'🔍'}
                title="No matches"
                text={`No chats match "${q.trim()}" here. Try All.`}
              />
            ) : (
              <EmptyView {...EMPTY[filter]} />
            )
          }
          contentContainerStyle={items.length === 0 ? { flexGrow: 1 } : undefined}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[colors.brand]} />
          }
          keyboardShouldPersistTaps="handled"
        />
      )}
    </View>
  );
}

function Row({ c }: { c: MobileConversation }) {
  const title = c.name || c.phone || 'Customer';
  return (
    <Pressable
      testID={`conv-${c.contactId}`}
      accessibilityRole="button"
      onPress={() => router.push(`/chat/${c.contactId}`)}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surface }]}
    >
      <Avatar name={c.name} size={52} />
      <View style={styles.rowBody}>
        <View style={styles.rowLine}>
          <Text style={styles.name} numberOfLines={1}>
            {title}
          </Text>
          <Text style={[styles.time, c.unread > 0 && { color: colors.accent, fontWeight: '600' }]}>
            {formatListTime(c.lastAt)}
          </Text>
        </View>
        <View style={styles.rowLine}>
          <Text style={styles.last} numberOfLines={1}>
            {c.lastFromUs ? '✓ ' : ''}
            {c.channel === 'instagram' ? 'Instagram · ' : ''}
            {c.lastText ?? 'No messages yet'}
          </Text>
          {c.unread > 0 ? (
            <View style={styles.badge}>
              <Text style={styles.badgeText}>{c.unread > 99 ? '99+' : c.unread}</Text>
            </View>
          ) : null}
        </View>
        {c.needsHuman || c.overdue || c.assignee || c.closed ? (
          <View style={styles.tags}>
            {c.needsHuman ? <Tag text="Needs a person" tone="warn" /> : null}
            {c.overdue ? <Tag text="Overdue" tone="danger" /> : null}
            {c.closed ? <Tag text="Closed" tone="plain" /> : null}
            {c.assignee ? <Tag text={c.assignee.name} tone="plain" /> : null}
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}

function Tag({ text, tone }: { text: string; tone: 'warn' | 'danger' | 'plain' }) {
  const t = {
    warn: { bg: colors.warnBg, fg: colors.warnText },
    danger: { bg: '#fdecea', fg: colors.danger },
    plain: { bg: colors.surface, fg: colors.muted },
  }[tone];
  return (
    <View style={[styles.tag, { backgroundColor: t.bg }]}>
      <Text style={[styles.tagText, { color: t.fg }]} numberOfLines={1}>
        {text}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  top: { paddingTop: 10, gap: 10, borderBottomWidth: 1, borderBottomColor: colors.border },
  searchBox: {
    marginHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderRadius: radius.pill,
    paddingHorizontal: 14,
    minHeight: 44,
  },
  searchIcon: { color: colors.muted, fontSize: 20, marginRight: 8 },
  searchInput: { flex: 1, fontSize: 16, color: colors.text, paddingVertical: 8 },
  chips: { paddingHorizontal: 16, gap: 8, paddingBottom: 10 },
  row: { flexDirection: 'row', gap: 14, paddingHorizontal: 16, paddingVertical: 12 },
  rowBody: { flex: 1, gap: 3, justifyContent: 'center' },
  rowLine: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  name: { flex: 1, fontSize: 17, fontWeight: '600', color: colors.text },
  time: { fontSize: 12, color: colors.muted },
  last: { flex: 1, fontSize: 15, color: colors.muted },
  badge: {
    minWidth: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  badgeText: { color: colors.white, fontSize: 12, fontWeight: '700' },
  tags: { flexDirection: 'row', gap: 6, marginTop: 4, flexWrap: 'wrap' },
  tag: { borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 2, maxWidth: 160 },
  tagText: { fontSize: 12, fontWeight: '600' },
  sep: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginLeft: 82 },
});
