import type {
  MobileChat,
  MobileMember,
  MobileMessage,
  MobileSavedReply,
} from '@nudgely/core/mobile';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { api, errorText } from '../../api';
import {
  chatRows,
  composerBlock,
  mergeMessages,
  prependOlder,
  type ChatRow,
} from '../../chat-rows';
import { Guard } from '../../components/Guard';
import { Banner, Button, ErrorView, LoadingView } from '../../components/ui';
import { formatClock, statusTicks, windowLeft } from '../../format';
import { useFocusPolling } from '../../hooks';
import { useBrand } from '../../session';
import { colors, radius, TOUCH } from '../../theme';

type Sheet = 'saved' | 'note' | 'assign' | null;

function ChatScreen() {
  const { contactId = '' } = useLocalSearchParams<{ contactId: string }>();
  const { slug, me } = useBrand();
  const insets = useSafeAreaInsets();

  const [chat, setChat] = useState<MobileChat | null>(null);
  const [messages, setMessages] = useState<MobileMessage[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [sheet, setSheet] = useState<Sheet>(null);
  const loaded = useRef(false);

  const load = useCallback(async () => {
    try {
      const res = await api.chat(slug, contactId);
      setChat(res);
      setMessages((prev) => (loaded.current ? mergeMessages(prev, res.messages) : res.messages));
      if (!loaded.current) setCursor(res.olderCursor);
      loaded.current = true;
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, [slug, contactId]);

  useFocusPolling(() => void load(), 10_000);

  async function loadOlder() {
    if (!cursor || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const res = await api.chat(slug, contactId, cursor);
      setMessages((prev) => prependOlder(prev, res.messages));
      setCursor(res.olderCursor);
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      setLoadingOlder(false);
    }
  }

  async function send() {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    setActionError(null);
    try {
      const res = await api.reply(slug, contactId, body);
      setText('');
      setMessages((prev) => [
        ...prev,
        {
          kind: 'out',
          id: res.messageId,
          at: new Date().toISOString(),
          text: body,
          template: null,
          status: 'queued',
          source: me?.user.name ?? 'You',
          problem: null,
        },
      ]);
      void load();
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      setSending(false);
    }
  }

  async function act(name: string, fn: () => Promise<unknown>) {
    setBusy(name);
    setActionError(null);
    try {
      await fn();
      await load();
      return true;
    } catch (e) {
      setActionError(errorText(e));
      return false;
    } finally {
      setBusy(null);
    }
  }

  const rows = useMemo(() => chatRows(messages), [messages]);

  const title = chat?.contact.name || chat?.contact.phone || 'Chat';
  const left = chat ? windowLeft(chat.window.endsAt) : null;
  const subtitle = !chat
    ? ''
    : chat.closed
      ? 'Closed'
      : chat.window.open
        ? `Reply window open${left ? ` · ${left}` : ''}`
        : 'Reply window closed';

  const header = (
    <Stack.Screen
      options={{
        headerTitle: () => (
          <View>
            <Text style={styles.headerTitle} numberOfLines={1}>
              {title}
            </Text>
            {subtitle ? <Text style={styles.headerSub}>{subtitle}</Text> : null}
          </View>
        ),
      }}
    />
  );

  if (!chat && error) {
    return (
      <>
        {header}
        <ErrorView message={error} onRetry={() => void load()} />
      </>
    );
  }
  if (!chat) {
    return (
      <>
        {header}
        <LoadingView label="Opening chat…" />
      </>
    );
  }

  const block = composerBlock(chat);
  const mine = chat.assignee?.userId === me?.user.id;

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: colors.wallpaper }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? insets.top + 44 : 0}
    >
      {header}
      <View style={styles.actions}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.actionRow}
        >
          {chat.canReply ? (
            mine ? (
              <Action
                testID="chat-unassign"
                label="Unassign"
                busy={busy === 'assign'}
                onPress={() => void act('assign', () => api.assign(slug, contactId, null))}
              />
            ) : (
              <Action
                testID="chat-assign-me"
                label="Assign to me"
                primary
                busy={busy === 'assign'}
                onPress={() => void act('assign', () => api.assign(slug, contactId, 'me'))}
              />
            )
          ) : null}
          {chat.canReply ? (
            <Action
              testID="chat-assign-other"
              label="Assign to…"
              onPress={() => setSheet('assign')}
            />
          ) : null}
          {chat.canReply ? (
            <Action
              testID="chat-close"
              label={chat.closed ? 'Reopen' : 'Close chat'}
              busy={busy === 'close'}
              onPress={() => void act('close', () => api.close(slug, contactId, !chat.closed))}
            />
          ) : null}
          <Action testID="chat-note" label="Add note" onPress={() => setSheet('note')} />
        </ScrollView>
        <Text style={styles.assignee}>
          {chat.assignee ? `Assigned to ${mine ? 'you' : chat.assignee.name}` : 'Not assigned'}
          {chat.contact.phone && chat.contact.name ? ` · ${chat.contact.phone}` : ''}
        </Text>
      </View>

      {actionError || error ? (
        <View style={{ padding: 8 }}>
          <Banner tone="error" text={actionError ?? error ?? ''} />
        </View>
      ) : null}

      <FlatList
        inverted
        data={rows}
        keyExtractor={(r) => r.key}
        renderItem={({ item }) => <RowView row={item} />}
        contentContainerStyle={{ paddingHorizontal: 10, paddingVertical: 8 }}
        ListEmptyComponent={
          <View style={styles.emptyChat}>
            <Text style={styles.event}>No messages yet</Text>
          </View>
        }
        ListFooterComponent={
          cursor ? (
            <View style={{ alignItems: 'center', paddingVertical: 10 }}>
              <Button
                small
                variant="secondary"
                title="Load older messages"
                loading={loadingOlder}
                onPress={() => void loadOlder()}
                testID="chat-load-older"
              />
            </View>
          ) : undefined
        }
        keyboardShouldPersistTaps="handled"
      />

      <View style={[styles.composerWrap, { paddingBottom: Math.max(insets.bottom, 8) }]}>
        {block ? (
          <View style={styles.blocked} testID="chat-blocked">
            <Text style={styles.blockedText}>{block}</Text>
          </View>
        ) : (
          <View style={styles.composer}>
            <Pressable
              testID="chat-saved-replies"
              accessibilityRole="button"
              accessibilityLabel="Saved replies"
              onPress={() => setSheet('saved')}
              style={styles.iconBtn}
            >
              <Text style={styles.iconBtnText}>{'⚡\uFE0E'}</Text>
            </Pressable>
            <TextInput
              testID="chat-input"
              value={text}
              onChangeText={setText}
              placeholder="Type a reply"
              placeholderTextColor="#8696a0"
              multiline
              style={styles.input}
            />
            <Pressable
              testID="chat-send"
              accessibilityRole="button"
              accessibilityLabel="Send"
              disabled={!text.trim() || sending}
              onPress={() => void send()}
              style={[styles.send, (!text.trim() || sending) && { opacity: 0.5 }]}
            >
              {sending ? (
                <ActivityIndicator color={colors.white} />
              ) : (
                <Text style={styles.sendText}>{'➤\uFE0E'}</Text>
              )}
            </Pressable>
          </View>
        )}
      </View>

      <SavedRepliesSheet
        visible={sheet === 'saved'}
        slug={slug}
        onClose={() => setSheet(null)}
        onPick={(r) => {
          setText((t) => (t.trim() ? `${t.trimEnd()} ${r.body}` : r.body));
          setSheet(null);
        }}
      />
      <NoteSheet
        visible={sheet === 'note'}
        onClose={() => setSheet(null)}
        onSave={async (note) => {
          const ok = await act('note', () => api.note(slug, contactId, note));
          if (ok) setSheet(null);
          return ok;
        }}
      />
      <AssignSheet
        visible={sheet === 'assign'}
        slug={slug}
        currentId={chat.assignee?.userId ?? null}
        onClose={() => setSheet(null)}
        onPick={(userId) => {
          setSheet(null);
          void act('assign', () => api.assign(slug, contactId, userId));
        }}
      />
    </KeyboardAvoidingView>
  );
}

function Action(props: {
  testID: string;
  label: string;
  onPress: () => void;
  busy?: boolean;
  primary?: boolean;
}) {
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      disabled={props.busy}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.action,
        props.primary && styles.actionPrimary,
        pressed && { opacity: 0.8 },
      ]}
    >
      {props.busy ? (
        <ActivityIndicator size="small" color={props.primary ? colors.white : colors.brand} />
      ) : (
        <Text style={[styles.actionText, props.primary && { color: colors.white }]}>
          {props.label}
        </Text>
      )}
    </Pressable>
  );
}

function RowView({ row }: { row: ChatRow }) {
  if (row.type === 'day') {
    return (
      <View style={styles.dayWrap}>
        <Text style={styles.day}>{row.label}</Text>
      </View>
    );
  }
  const m = row.m;
  switch (m.kind) {
    case 'event':
      return (
        <View style={styles.dayWrap} testID={`msg-${m.id}`}>
          <Text style={styles.event}>{m.text}</Text>
        </View>
      );
    case 'note':
      return (
        <View style={styles.note} testID={`msg-${m.id}`}>
          <Text style={styles.noteHead}>Note{m.author ? ` · ${m.author}` : ''}</Text>
          <Text style={styles.msgText}>{m.text}</Text>
          <Text style={styles.meta}>{formatClock(m.at)}</Text>
        </View>
      );
    case 'in':
      return (
        <Bubble side="in" id={m.id}>
          {m.hidden ? (
            <Text style={[styles.msgText, styles.italic]}>This message was hidden</Text>
          ) : (
            <>
              {m.media ? <Text style={styles.media}>📎 {m.media}</Text> : null}
              {m.button ? <Text style={styles.buttonTap}>Tapped “{m.button}”</Text> : null}
              {m.text ? <Text style={styles.msgText}>{m.text}</Text> : null}
              {!m.text && !m.media && !m.button ? (
                <Text style={[styles.msgText, styles.italic]}>Message</Text>
              ) : null}
            </>
          )}
          <Text style={styles.meta}>{formatClock(m.at)}</Text>
        </Bubble>
      );
    case 'out': {
      const ticks = statusTicks(m.status);
      return (
        <Bubble side="out" id={m.id}>
          {m.source ? <Text style={styles.source}>{m.source}</Text> : null}
          {m.template ? <Text style={styles.template}>Template · {m.template}</Text> : null}
          {m.text ? <Text style={styles.msgText}>{m.text}</Text> : null}
          {m.problem ? <Text style={styles.problem}>{m.problem}</Text> : null}
          <Text style={styles.meta}>
            {formatClock(m.at)}{' '}
            <Text
              style={{
                color:
                  ticks.tone === 'blue'
                    ? colors.tickBlue
                    : ticks.tone === 'red'
                      ? colors.danger
                      : colors.muted,
                fontWeight: '700',
              }}
            >
              {ticks.text}
            </Text>
          </Text>
        </Bubble>
      );
    }
  }
}

function Bubble({ side, id, children }: { side: 'in' | 'out'; id: string; children: ReactNode }) {
  return (
    <View
      testID={`msg-${id}`}
      style={[styles.bubble, side === 'out' ? styles.bubbleOut : styles.bubbleIn]}
    >
      {children}
    </View>
  );
}

function SheetFrame({
  visible,
  title,
  onClose,
  children,
}: {
  visible: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.sheetBackdrop}
      >
        <Pressable style={{ flex: 1 }} onPress={onClose} accessibilityLabel="Close" />
        <View style={[styles.sheet, { paddingBottom: insets.bottom + 16 }]}>
          <View style={styles.sheetHead}>
            <Text style={styles.sheetTitle}>{title}</Text>
            <Pressable
              onPress={onClose}
              style={styles.sheetClose}
              accessibilityRole="button"
              testID="sheet-close"
            >
              <Text style={{ fontSize: 22, color: colors.muted }}>✕</Text>
            </Pressable>
          </View>
          {children}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

/** Loads a sheet's list the first time it opens (and again after a failure). */
function useSheetData<T>(visible: boolean, fetcher: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fetcherRef = useRef(fetcher);
  useEffect(() => {
    fetcherRef.current = fetcher;
  }, [fetcher]);
  useEffect(() => {
    if (!visible || data !== null) return;
    let alive = true;
    fetcherRef.current().then(
      (d) => {
        if (!alive) return;
        setData(d);
        setError(null);
      },
      (e: unknown) => {
        if (alive) setError(errorText(e));
      },
    );
    return () => {
      alive = false;
    };
  }, [visible, data]);
  return { data, error };
}

function SavedRepliesSheet(props: {
  visible: boolean;
  slug: string;
  onClose: () => void;
  onPick: (r: MobileSavedReply) => void;
}) {
  const { data, error } = useSheetData(props.visible, () =>
    api.savedReplies(props.slug).then((r) => r.replies),
  );
  return (
    <SheetFrame visible={props.visible} title="Saved replies" onClose={props.onClose}>
      {error ? <Banner tone="error" text={error} /> : null}
      {!data && !error ? <ActivityIndicator color={colors.brand} style={{ margin: 24 }} /> : null}
      {data && data.length === 0 ? (
        <Text style={styles.sheetEmpty}>
          No saved replies yet. Add them on the web, in Inbox → Saved replies.
        </Text>
      ) : null}
      <ScrollView style={{ maxHeight: 420 }}>
        {data?.map((r) => (
          <Pressable
            key={r.id}
            testID={`saved-reply-${r.id}`}
            accessibilityRole="button"
            onPress={() => props.onPick(r)}
            style={({ pressed }) => [
              styles.sheetRow,
              pressed && { backgroundColor: colors.surface },
            ]}
          >
            <Text style={styles.sheetRowTitle}>{r.title}</Text>
            <Text style={styles.sheetRowText} numberOfLines={2}>
              {r.body}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
    </SheetFrame>
  );
}

function NoteSheet(props: {
  visible: boolean;
  onClose: () => void;
  onSave: (text: string) => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  return (
    <SheetFrame visible={props.visible} title="Add a note" onClose={props.onClose}>
      <Text style={styles.sheetHint}>Notes are only seen by your team, never by the customer.</Text>
      <TextInput
        testID="note-input"
        value={text}
        onChangeText={setText}
        placeholder="Write a note for your team"
        placeholderTextColor="#8696a0"
        multiline
        autoFocus
        style={styles.noteInput}
      />
      <Button
        title="Save note"
        testID="note-save"
        loading={saving}
        disabled={!text.trim()}
        onPress={() => {
          setSaving(true);
          void props.onSave(text.trim()).then((ok) => {
            setSaving(false);
            if (ok) setText('');
          });
        }}
      />
    </SheetFrame>
  );
}

function AssignSheet(props: {
  visible: boolean;
  slug: string;
  currentId: string | null;
  onClose: () => void;
  onPick: (userId: string | null) => void;
}) {
  const { data, error } = useSheetData<MobileMember[]>(props.visible, () =>
    api.members(props.slug).then((r) => r.members),
  );
  return (
    <SheetFrame visible={props.visible} title="Assign to a teammate" onClose={props.onClose}>
      {error ? <Banner tone="error" text={error} /> : null}
      {!data && !error ? <ActivityIndicator color={colors.brand} style={{ margin: 24 }} /> : null}
      <ScrollView style={{ maxHeight: 420 }}>
        {data?.map((m) => (
          <Pressable
            key={m.userId}
            testID={`member-${m.userId}`}
            accessibilityRole="button"
            onPress={() => props.onPick(m.userId)}
            style={({ pressed }) => [
              styles.sheetRow,
              styles.memberRow,
              pressed && { backgroundColor: colors.surface },
            ]}
          >
            <View
              style={[styles.dot, { backgroundColor: m.available ? colors.accent : '#aeb8be' }]}
            />
            <View style={{ flex: 1 }}>
              <Text style={styles.sheetRowTitle}>{m.name}</Text>
              <Text style={styles.sheetRowText}>
                {m.available ? 'Taking chats' : 'Not taking chats'}
              </Text>
            </View>
            {m.userId === props.currentId ? <Text style={styles.current}>Assigned</Text> : null}
          </Pressable>
        ))}
        {props.currentId ? (
          <Pressable
            testID="member-none"
            accessibilityRole="button"
            onPress={() => props.onPick(null)}
            style={({ pressed }) => [
              styles.sheetRow,
              pressed && { backgroundColor: colors.surface },
            ]}
          >
            <Text style={[styles.sheetRowTitle, { color: colors.danger }]}>Remove assignment</Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </SheetFrame>
  );
}

export default function Chat() {
  return (
    <Guard>
      <ChatScreen />
    </Guard>
  );
}

const styles = StyleSheet.create({
  headerTitle: { color: colors.white, fontSize: 17, fontWeight: '700', maxWidth: 260 },
  headerSub: { color: '#d7f5ec', fontSize: 12, marginTop: 1 },
  actions: {
    backgroundColor: colors.white,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  actionRow: { gap: 8, paddingHorizontal: 10, paddingTop: 10 },
  action: {
    minHeight: 40,
    paddingHorizontal: 14,
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.white,
    justifyContent: 'center',
  },
  actionPrimary: { backgroundColor: colors.brand, borderColor: colors.brand },
  actionText: { color: colors.brand, fontWeight: '600', fontSize: 14 },
  assignee: { color: colors.muted, fontSize: 12, paddingHorizontal: 14, paddingVertical: 8 },
  emptyChat: { alignItems: 'center', padding: 24, transform: [{ scaleY: -1 }] },
  dayWrap: { alignItems: 'center', marginVertical: 8 },
  day: {
    backgroundColor: colors.eventPill,
    color: colors.muted,
    fontSize: 12,
    fontWeight: '600',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.sm,
    overflow: 'hidden',
  },
  event: {
    backgroundColor: colors.eventPill,
    color: colors.muted,
    fontSize: 12.5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.sm,
    overflow: 'hidden',
    textAlign: 'center',
    maxWidth: '85%',
  },
  bubble: {
    maxWidth: '82%',
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingTop: 6,
    paddingBottom: 4,
    marginVertical: 2,
    shadowColor: '#000',
    shadowOpacity: 0.06,
    shadowRadius: 1,
    shadowOffset: { width: 0, height: 1 },
    elevation: 1,
  },
  bubbleOut: { alignSelf: 'flex-end', backgroundColor: colors.outBubble, borderTopRightRadius: 2 },
  bubbleIn: { alignSelf: 'flex-start', backgroundColor: colors.inBubble, borderTopLeftRadius: 2 },
  msgText: { color: colors.text, fontSize: 16, lineHeight: 22 },
  italic: { fontStyle: 'italic', color: colors.muted },
  meta: { color: colors.muted, fontSize: 11, alignSelf: 'flex-end', marginTop: 2 },
  source: { color: colors.brandDark, fontSize: 12, fontWeight: '700', marginBottom: 2 },
  template: { color: colors.muted, fontSize: 12, marginBottom: 2 },
  problem: { color: colors.danger, fontSize: 13, marginTop: 4 },
  media: { color: colors.muted, fontSize: 14, marginBottom: 2 },
  buttonTap: { color: colors.brandDark, fontSize: 14, fontWeight: '600', marginBottom: 2 },
  note: {
    alignSelf: 'center',
    width: '92%',
    backgroundColor: colors.note,
    borderColor: colors.noteBorder,
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    marginVertical: 4,
  },
  noteHead: { color: colors.warnText, fontSize: 12, fontWeight: '700', marginBottom: 2 },
  composerWrap: { paddingHorizontal: 8, paddingTop: 6, backgroundColor: colors.wallpaper },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: 6 },
  iconBtn: {
    width: TOUCH,
    height: TOUCH,
    borderRadius: TOUCH / 2,
    backgroundColor: colors.white,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconBtnText: { fontSize: 20, color: colors.brand },
  input: {
    flex: 1,
    minHeight: TOUCH,
    maxHeight: 140,
    backgroundColor: colors.white,
    borderRadius: 24,
    paddingHorizontal: 16,
    paddingTop: 13,
    paddingBottom: 13,
    fontSize: 16,
    color: colors.text,
  },
  send: {
    width: TOUCH,
    height: TOUCH,
    borderRadius: TOUCH / 2,
    backgroundColor: colors.brand,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendText: { color: colors.white, fontSize: 20, marginLeft: 3 },
  blocked: {
    backgroundColor: colors.white,
    borderRadius: radius.md,
    padding: 14,
    marginBottom: 4,
  },
  blockedText: { color: colors.muted, fontSize: 14, lineHeight: 20, textAlign: 'center' },
  sheetBackdrop: { flex: 1, backgroundColor: '#0006' },
  sheet: {
    backgroundColor: colors.white,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    paddingHorizontal: 16,
    paddingTop: 8,
    gap: 12,
  },
  sheetHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sheetTitle: { fontSize: 18, fontWeight: '700', color: colors.text },
  sheetClose: { width: TOUCH, height: TOUCH, alignItems: 'center', justifyContent: 'center' },
  sheetHint: { color: colors.muted, fontSize: 14 },
  sheetEmpty: { color: colors.muted, fontSize: 15, textAlign: 'center', padding: 16 },
  sheetRow: {
    minHeight: TOUCH + 8,
    paddingVertical: 10,
    paddingHorizontal: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
    justifyContent: 'center',
  },
  memberRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  sheetRowTitle: { fontSize: 16, fontWeight: '600', color: colors.text },
  sheetRowText: { fontSize: 14, color: colors.muted, marginTop: 2 },
  noteInput: {
    minHeight: 110,
    borderWidth: 1,
    borderColor: '#d1d7db',
    borderRadius: radius.md,
    padding: 12,
    fontSize: 16,
    textAlignVertical: 'top',
    color: colors.text,
    backgroundColor: colors.note,
  },
  dot: { width: 10, height: 10, borderRadius: 5 },
  current: { color: colors.brand, fontWeight: '600', fontSize: 13 },
});
