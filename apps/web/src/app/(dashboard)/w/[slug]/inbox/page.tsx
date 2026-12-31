import type { Metadata } from 'next';
import Link from 'next/link';
import {
  ArrowLeft,
  AtSign,
  CheckCheck,
  CircleSlash,
  Clock3,
  IndianRupee,
  List,
  MessageCircleMore,
  MousePointerClick,
  Phone,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  RotateCcw,
  UserRound,
  Users,
} from 'lucide-react';
import { HELPDESK_INFO, can, type KeywordAction } from '@nudgely/core';
import { whatsAppProviderFor } from '@nudgely/adapters';
import {
  CONVERSATION_FILTERS,
  contactCallAccess,
  contactCalls,
  activeHelpdesk,
  contactTickets,
  contactTimeline,
  copilotPanel,
  inboxRetryStates,
  getAiSettings,
  getAutoReplies,
  getChatAi,
  getContact,
  getInboxSettings,
  groupInboxList,
  latestFormSentTo,
  listPaymentRequests,
  payComposer,
  publishedForms,
  listChannelAccounts,
  listInboxMembers,
  listSavedReplies,
  listConversations,
  listKeywordRules,
  noteViewAsInbox,
  listMemories,
  replyWindow,
  type ConversationFilter,
  type ConversationRow,
} from '@nudgely/db';
import {
  addKeywordAction,
  deleteKeywordAction,
  saveAutoRepliesAction,
  sendReplyAction,
  simulateReplyAction,
  sendMediaAction,
} from '@/app/reply-actions';
import { sendChatMenuAction } from '@/app/chat-menu-actions';
import { createTicketAction } from '@/app/helpdesk-actions';
import {
  addNoteAction,
  assignAction,
  deleteNoteAction,
  deleteSavedReplyAction,
  saveInboxSettingsAction,
  saveSavedReplyAction,
  setAvailabilityAction,
  setClosedAction,
} from '@/app/team-inbox-actions';
import { addMemoryAction, deleteMemoryAction, setChatAiAction } from '@/app/ai-actions';
import {
  copilotDraftAction,
  copilotImproveAction,
  copilotSummaryAction,
  copilotTranslateInAction,
  copilotTranslateOutAction,
  setAgentLanguageAction,
} from '@/app/copilot-actions';
import { MemoryPanel, RunButton } from '@/components/ai-forms';
import { ActionButton } from '@/components/forms';
import { CreateTicketButton, TicketStrip } from '@/components/helpdesk-ticket';
import { AddKeywordForm, AutoRepliesForm, SimulateReplyForm } from '@/components/reply-forms';
import { ScrollToBottom } from '@/components/scroll-to-bottom';
import {
  AssignSelect,
  InboxSettingsForm,
  SavedReplyForm,
  SavedReplyRow,
} from '@/components/team-inbox-forms';
import { searchProductsAction, sendProductsAction } from '@/app/catalog-actions';
import { sendFormAction, simulateFormAction } from '@/app/form-actions';
import { SimulateFormPanel } from '@/components/form-picker';
import { PayRequestList, PayRequestPanel } from '@/components/pay-request';
import {
  requestPaymentAction,
  simulatePaymentAction,
  updateOrderStatusAction,
} from '@/app/pay-actions';
import { payView } from '@/lib/pay-view';
import { TopBar } from '@/components/top-bar';
import { requestCallPermissionAction } from '@/app/call-actions';
import { CallControls } from '@/components/call-controls';
import { ContactCalls } from '@/components/call-history';
import { credentialVault } from '@/lib/keys';
import { Avatar, listTime, Ticks, WaConversation, WaHeader, WaNote } from '@/components/wa-chat';
import { WaComposer } from '@/components/wa-composer';
import { GroupChatRows } from '@/components/wa-group-inbox';
import { retryInboxMessageAction } from '@/app/smart-retry-actions';
import { RetryMessageButton } from '@/components/smart-retry-forms';
import { appPool } from '@/lib/db';
import { sandboxChannelEnabled } from '@/lib/flags';
import { requireMembership } from '@/lib/session';
import { inboxAccess, inboxHiddenText, maskChatRows } from '@/lib/view-as';

export const metadata: Metadata = { title: 'Inbox' };
export const dynamic = 'force-dynamic';

const FILTER_LABEL: Record<ConversationFilter, string> = {
  all: 'All',
  mine: 'Mine',
  unassigned: 'Unassigned',
  waiting: 'Waiting',
  overdue: 'Overdue',
  closed: 'Closed',
  unread: 'Unread',
  needs_human: 'Needs a person',
  stop: 'Opt-outs',
  buttons: 'Button replies',
  free_text: 'Messages',
  instagram: 'Instagram',
};

const ACTION_TEXT: Record<KeywordAction, string> = {
  optout_marketing: 'Opt out of promotions',
  optout_all: 'Opt out of all WhatsApp messages',
  optin_marketing: 'Subscribe again (only people who opted in before)',
};

const isUuid = (v: string | undefined): v is string => !!v && /^[0-9a-f-]{36}$/i.test(v);

function hoursLeft(d: Date): string {
  const m = Math.max(1, Math.round((d.getTime() - Date.now()) / 60_000));
  return m < 60 ? `${m} min` : `${Math.round(m / 60)} h`;
}

/** How long a customer has been waiting: "4 min", "2 h". */
function waited(since: Date): string {
  const m = Math.max(1, Math.floor((Date.now() - since.getTime()) / 60_000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h`;
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((p) => p[0] ?? '')
    .join('')
    .slice(0, 2)
    .toUpperCase();

function ChatRow({
  c,
  href,
  active,
  me,
}: {
  c: ConversationRow;
  href: string;
  active: boolean;
  me: string;
}) {
  const name = c.name ?? c.phone ?? 'Customer';
  return (
    <li>
      <Link
        href={href}
        aria-current={active ? 'true' : undefined}
        className={`flex items-center gap-3 px-3 py-2.5 transition-colors hover:bg-wa-selected ${active ? 'bg-wa-selected' : ''}`}
      >
        <Avatar name={c.name ?? c.phone} size={48} />
        <span className="min-w-0 flex-1 border-b border-border/60 pb-2.5">
          <span className="flex items-baseline gap-2">
            <span className="flex-1 truncate font-medium text-fg">{name}</span>
            <span
              className={`shrink-0 text-xs ${c.unread ? 'font-semibold text-wa-accent' : 'text-fg-subtle'}`}
            >
              {listTime(c.lastAt)}
            </span>
          </span>
          <span className="mt-0.5 flex items-center gap-1.5 text-sm text-fg-muted">
            {c.lastFromUs && c.lastStatus ? <Ticks status={c.lastStatus} /> : null}
            {!c.lastFromUs && c.lastIntent === 'stop' ? (
              <CircleSlash aria-label="Opted out" className="size-3.5 shrink-0 text-danger" />
            ) : null}
            {!c.lastFromUs &&
            (c.lastIntent === 'button_reply' || c.lastIntent === 'quick_reply') ? (
              <MousePointerClick aria-label="Button reply" className="size-3.5 shrink-0" />
            ) : null}
            {c.channel === 'instagram' ? (
              <span
                className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[#fdeef4] px-1.5 text-[0.6875rem] font-medium text-[#b4235a]"
                data-testid="chat-instagram"
              >
                <AtSign aria-hidden className="size-3" />
                Instagram
              </span>
            ) : null}
            <span className="flex-1 truncate">{c.lastText ?? 'Message'}</span>
            {c.waitingSince ? (
              <span
                className={`inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 text-[0.6875rem] font-medium ${c.overdue ? 'bg-danger-bg text-danger' : 'bg-warning-bg text-warning'}`}
                title={c.overdue ? 'Waiting longer than your reply target' : 'Waiting for a reply'}
                data-testid="chat-waiting"
              >
                <Clock3 aria-hidden className="size-3" />
                {waited(c.waitingSince)}
                <span className="sr-only">{c.overdue ? ' overdue' : ' waiting'}</span>
              </span>
            ) : null}
            {c.closed ? (
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-surface-2 px-1.5 text-[0.6875rem] text-fg-muted">
                <CheckCheck aria-hidden className="size-3" />
                Closed
              </span>
            ) : null}
            {c.assignee ? (
              <span
                title={`Assigned to ${c.assignee.userId === me ? 'you' : c.assignee.name}`}
                className={`grid size-5 shrink-0 place-items-center rounded-full text-[0.625rem] font-semibold ${c.assignee.userId === me ? 'bg-wa-accent text-white' : 'bg-surface-2 text-fg-muted'}`}
              >
                {initials(c.assignee.name)}
                <span className="sr-only">
                  {' '}
                  assigned to {c.assignee.userId === me ? 'you' : c.assignee.name}
                </span>
              </span>
            ) : null}
            {c.needsHuman ? (
              <span className="shrink-0 rounded-full bg-warning-bg px-2 text-[0.6875rem] font-medium text-warning">
                Needs a person
              </span>
            ) : null}
            {c.unread ? (
              <span className="grid h-5 min-w-5 shrink-0 place-items-center rounded-full bg-wa-accent px-1.5 text-[0.6875rem] font-semibold text-white">
                {c.unread}
              </span>
            ) : null}
          </span>
        </span>
      </Link>
    </li>
  );
}

export default async function InboxPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ filter?: string; q?: string; c?: string; pay?: string }>;
}) {
  const { slug } = await params;
  const q = await searchParams;
  const { user, membership: realMembership, viewAs } = await requireMembership(slug);
  // Nudgely support viewing the brand (109): the inbox only when the brand allows it, always read
  // only (every button below uses the analyst role), contacts masked unless the brand shows them.
  // 113: and never for sales staff (the database refuses them too).
  const access = inboxAccess(viewAs);
  const membership =
    access.kind === 'support' ? { ...realMembership, role: access.uiRole } : realMembership;
  const actor = {
    workspaceId: membership.workspaceId,
    userId: user.id,
    role: access.kind === 'support' ? access.readRole : membership.role,
  };
  const maskContacts = access.kind === 'support' && access.maskContacts;
  const selected = isUuid(q.c) ? q.c : null;
  if (
    access.kind === 'hidden' ||
    (access.kind === 'member' && !can(membership.role, 'timeline.read')) ||
    (access.kind === 'support' &&
      !(await noteViewAsInbox(appPool(), user.id, membership.workspaceId, selected)))
  )
    return (
      <>
        <TopBar title="Inbox" />
        <main className="p-4 lg:p-6">
          <p className="text-fg-muted" data-testid="inbox-hidden">
            {access.kind === 'member'
              ? 'Your role cannot see customer chats.'
              : inboxHiddenText(access.kind === 'hidden' ? access.reason : 'brand')}
          </p>
        </main>
      </>
    );
  const filter = (CONVERSATION_FILTERS as readonly string[]).includes(q.filter ?? '')
    ? (q.filter as ConversationFilter)
    : 'all';
  // With masked contacts, searching by number would confirm a number: names only then.
  const rawSearch = (q.q ?? '').slice(0, 60);
  const search = maskContacts && /\d{4,}/.test(rawSearch) ? '' : rawSearch;
  const canManageKeywords = can(membership.role, 'workspace.settings.edit');
  const pool = appPool();
  const [chats, keywords, accounts, autoReplies, ai, members, savedReplies, inboxSettings] =
    await Promise.all([
      listConversations(pool, actor, { filter, search }).then((r) => maskChatRows(r, maskContacts)),
      can(membership.role, 'consents.read') ? listKeywordRules(pool, actor) : Promise.resolve([]),
      can(membership.role, 'channels.read')
        ? listChannelAccounts(pool, actor)
        : Promise.resolve([]),
      can(membership.role, 'consents.read') ? getAutoReplies(pool, actor) : Promise.resolve(null),
      can(membership.role, 'workspace.settings.read')
        ? getAiSettings(pool, actor)
        : Promise.resolve(null),
      listInboxMembers(pool, actor),
      listSavedReplies(pool, actor),
      getInboxSettings(pool, actor),
    ]);
  const forms = can(membership.role, 'inbox.reply') ? await publishedForms(pool, actor) : [];
  // WhatsApp groups (H3) on top of the full list.
  const groupChats =
    filter === 'all' && !search ? await groupInboxList(pool, actor).catch(() => []) : [];
  const meMember = members.find((m) => m.userId === user.id) ?? null;
  const canAdmin = can(membership.role, 'members.manage');
  const [timeline, window, contact, chatAi, memories, helpdesk, tickets, retries] = selected
    ? await Promise.all([
        contactTimeline(pool, actor, selected, { limit: 120 }),
        replyWindow(pool, actor, selected),
        getContact(
          pool,
          access.kind === 'support' ? { ...actor, role: access.profileRole } : actor,
          selected,
        ),
        getChatAi(pool, actor, selected),
        listMemories(pool, actor, selected),
        activeHelpdesk(pool, actor),
        contactTickets(pool, actor, selected, 10),
        // Failed messages that can be retried (smart retries, F2).
        can(membership.role, 'inbox.reply')
          ? inboxRetryStates(pool, actor, selected)
          : Promise.resolve({} as Awaited<ReturnType<typeof inboxRetryStates>>),
      ])
    : [null, null, null, null, [], null, [], {}];
  const offerSimulate =
    sandboxChannelEnabled() &&
    can(membership.role, 'campaigns.send') &&
    accounts.some((a) => a.sandbox && a.status === 'active');
  const simForm =
    offerSimulate && contact?.phone ? await latestFormSentTo(pool, actor, contact.phone) : null;
  const [pay, payRequests] =
    selected && can(membership.role, 'inbox.reply')
      ? await Promise.all([
          payComposer(pool, actor, selected),
          listPaymentRequests(pool, actor, { contactId: selected, limit: 10 }),
        ])
      : [null, []];
  const openPay = q.pay === '1';
  // AI copilot in the composer (A1): usage, languages and saved translations. Never break the inbox.
  const copilot =
    selected && can(membership.role, 'inbox.reply')
      ? await copilotPanel(pool, actor, selected).catch(() => null)
      : null;
  // WhatsApp calling: who may be called, and this customer's recent calls. Never break the inbox.
  const [callAccess, calls] =
    selected && window?.channel !== 'instagram'
      ? await Promise.all([
          can(membership.role, 'inbox.reply')
            ? contactCallAccess(
                pool,
                credentialVault(),
                actor,
                selected,
                whatsAppProviderFor,
              ).catch(() => null)
            : Promise.resolve(null),
          can(membership.role, 'inbox.reply')
            ? contactCalls(pool, actor, selected, 20).catch(() => [])
            : Promise.resolve([]),
        ])
      : [null, []];
  const builtIn = keywords.filter((k) => k.builtIn);
  const custom = keywords.filter((k) => !k.builtIn);
  const qs = (extra: Record<string, string | null>) => {
    const p = new URLSearchParams();
    if (filter !== 'all') p.set('filter', filter);
    if (search) p.set('q', search);
    for (const [k, v] of Object.entries(extra))
      if (v) p.set(k, v);
      else p.delete(k);
    const s = p.toString();
    return `/w/${slug}/inbox${s ? `?${s}` : ''}`;
  };
  const contactName = contact
    ? [contact.firstName, contact.lastName].filter(Boolean).join(' ') || contact.phone || 'Customer'
    : 'Customer';
  const canReply = can(membership.role, 'inbox.reply');
  const openChat = selected ? (chats.find((c) => c.contactId === selected) ?? null) : null;
  // The open chat may be outside the current filter: read its state on its own.
  const chatState =
    openChat ??
    (selected
      ? (maskChatRows(
          await listConversations(pool, actor, { search: '', limit: 200 }),
          maskContacts,
        ).find((c) => c.contactId === selected) ?? null)
      : null);
  const ig = window?.channel === 'instagram';
  const locked = !window
    ? null
    : !canReply
      ? 'Your role can read chats but not reply.'
      : ig && window.reason === 'no_number'
        ? 'The Instagram account this chat came in on is disconnected.'
        : ig && window.reason === 'window_closed'
          ? 'More than 7 days since their last message. Instagram does not allow a reply until they write again.'
          : window.reason === 'opted_out'
            ? 'They opted out of all WhatsApp messages. You cannot reply.'
            : window.reason === 'no_number'
              ? 'No working WhatsApp number to reply from.'
              : window.reason === 'window_closed'
                ? 'More than 24 hours since their last message. WhatsApp only allows an approved template now.'
                : null;

  return (
    <>
      <TopBar title="Inbox" />
      <main className="space-y-6 p-3 lg:p-5">
        <div className="flex h-[calc(100dvh-12.5rem-env(safe-area-inset-bottom))] min-h-[420px] overflow-hidden rounded-xl border border-border bg-bg shadow-md lg:h-[calc(100dvh-8.5rem)] lg:min-h-[560px]">
          {/* Chat list */}
          <aside
            aria-label="Chats"
            className={`w-full flex-col border-r border-border md:flex md:w-[340px] lg:w-[380px] ${selected ? 'hidden' : 'flex'}`}
          >
            <div className="flex h-14 items-center gap-3 bg-wa-panel px-4">
              <span className="grid size-10 place-items-center rounded-full bg-wa-accent text-white">
                <MessageCircleMore aria-hidden className="size-5" />
              </span>
              <span className="flex-1">
                <span className="block font-semibold">Chats</span>
                <span className="block text-xs text-fg-muted">
                  {chats.length} {chats.length === 1 ? 'conversation' : 'conversations'}
                </span>
              </span>
              {meMember && canReply ? (
                <RunButton
                  action={setAvailabilityAction.bind(null, slug, !meMember.available, undefined)}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ${meMember.available ? 'bg-success-bg text-success' : 'bg-surface-2 text-fg-muted'}`}
                >
                  <span
                    aria-hidden
                    className={`size-2 rounded-full ${meMember.available ? 'bg-success' : 'bg-fg-subtle'}`}
                  />
                  {meMember.available ? 'Taking chats' : 'Away'}
                  <span className="sr-only">
                    {meMember.available
                      ? ': set yourself away from new chats'
                      : ': start taking new chats'}
                  </span>
                </RunButton>
              ) : null}
              {canReply ? (
                <Link
                  href={`/w/${slug}/inbox/calls`}
                  className="grid size-9 place-items-center rounded-full text-fg-muted hover:bg-wa-selected"
                  data-testid="inbox-calls-link"
                  title="Calls"
                >
                  <Phone aria-hidden className="size-4" />
                  <span className="sr-only">Calls</span>
                </Link>
              ) : null}
            </div>
            <form action={`/w/${slug}/inbox`} className="px-3 pt-2">
              {filter !== 'all' ? <input type="hidden" name="filter" value={filter} /> : null}
              <label className="flex h-9 items-center gap-2 rounded-lg bg-wa-panel px-3 text-sm focus-within:ring-2 focus-within:ring-wa-accent">
                <Search aria-hidden className="size-4 text-fg-subtle" />
                <span className="sr-only">Search chats</span>
                <input
                  name="q"
                  defaultValue={search}
                  placeholder="Search name or number"
                  className="min-w-0 flex-1 bg-transparent outline-none"
                />
              </label>
            </form>
            <nav aria-label="Filter chats" className="flex gap-1.5 overflow-x-auto px-3 py-2">
              {CONVERSATION_FILTERS.map((f) => (
                <Link
                  key={f}
                  href={`/w/${slug}/inbox?${new URLSearchParams({ ...(f !== 'all' ? { filter: f } : {}), ...(search ? { q: search } : {}) })}`}
                  aria-current={f === filter ? 'page' : undefined}
                  className={`shrink-0 rounded-full px-3 py-1 text-sm transition-colors ${f === filter ? 'bg-wa-accent/15 font-medium text-[#008069] dark:text-wa-accent' : 'bg-wa-panel text-fg-muted hover:bg-wa-selected'}`}
                >
                  {FILTER_LABEL[f]}
                </Link>
              ))}
            </nav>
            <ul className="flex-1 overflow-y-auto">
              <GroupChatRows groups={groupChats} slug={slug} />
              {chats.map((c) => (
                <ChatRow
                  key={c.contactId}
                  c={c}
                  href={qs({ c: c.contactId })}
                  active={c.contactId === selected}
                  me={user.id}
                />
              ))}
              {chats.length === 0 ? (
                <li className="px-6 py-12 text-center text-sm text-fg-muted">
                  {filter === 'mine' && !search
                    ? 'No open chats assigned to you.'
                    : search || filter !== 'all'
                      ? 'No chats match.'
                      : 'No chats yet. When customers reply to your messages, they show up here.'}
                </li>
              ) : null}
            </ul>
          </aside>

          {/* Open chat */}
          <section
            aria-label="Chat"
            className={`min-w-0 flex-1 flex-col ${selected ? 'flex max-md:fixed max-md:inset-0 max-md:z-40 max-md:bg-bg max-md:pt-[env(safe-area-inset-top)] max-md:pb-[env(safe-area-inset-bottom)]' : 'hidden md:flex'}`}
          >
            {selected && timeline ? (
              <>
                <WaHeader
                  name={
                    contactName === 'Customer' && chatState?.name ? chatState.name : contactName
                  }
                  avatar={
                    <span className="flex items-center gap-2">
                      <Link href={qs({ c: null })} aria-label="Back to chats" className="md:hidden">
                        <ArrowLeft aria-hidden className="size-5" />
                      </Link>
                      <Avatar name={contactName} size={40} />
                    </span>
                  }
                  sub={
                    ig
                      ? `Instagram${window?.open && window.endsAt ? ` · ${window.humanAgent ? 'only a person can reply now, ' : ''}open for ${hoursLeft(window.endsAt)}` : ''}`
                      : window?.open && window.endsAt
                        ? `${contact?.phone ?? ''} · reply window open for ${hoursLeft(window.endsAt)}`
                        : (contact?.phone ?? undefined)
                  }
                  right={
                    <span className="flex items-center gap-2 max-sm:w-full max-sm:overflow-x-auto max-sm:pb-0.5 sm:flex-wrap sm:justify-end">
                      {callAccess ? (
                        <CallControls
                          key={selected}
                          slug={slug}
                          contactId={selected}
                          name={
                            contactName === 'Customer' && chatState?.name
                              ? chatState.name
                              : contactName
                          }
                          access={callAccess}
                          canSetup={can(membership.role, 'channels.manage')}
                          request={requestCallPermissionAction.bind(null, slug, selected)}
                        />
                      ) : null}
                      {canReply ? (
                        <AssignSelect
                          key={`${selected}:${chatState?.assignee?.userId ?? ''}`}
                          action={assignAction.bind(null, slug, selected)}
                          members={members}
                          current={chatState?.assignee?.userId ?? null}
                          me={user.id}
                        />
                      ) : chatState?.assignee ? (
                        <span className="rounded-full bg-white/15 px-3 py-1.5 text-sm">
                          {chatState.assignee.name}
                        </span>
                      ) : null}
                      {canReply ? (
                        <RunButton
                          action={setClosedAction.bind(null, slug, selected, !chatState?.closed)}
                          className="inline-flex items-center gap-1.5 rounded-full bg-white/15 px-3 py-1.5 text-sm hover:bg-white/25"
                        >
                          {chatState?.closed ? (
                            <RotateCcw aria-hidden className="size-4" />
                          ) : (
                            <CheckCheck aria-hidden className="size-4" />
                          )}
                          <span className="hidden sm:inline">
                            {chatState?.closed ? 'Reopen' : 'Close'}
                          </span>
                          <span className="sr-only sm:hidden">
                            {chatState?.closed ? 'Reopen chat' : 'Close chat'}
                          </span>
                        </RunButton>
                      ) : null}
                      {ai?.enabled && chatAi && canReply ? (
                        <RunButton
                          action={setChatAiAction.bind(null, slug, selected, !chatAi.paused)}
                          className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm ${chatAi.paused ? 'bg-white/15 hover:bg-white/25' : 'bg-white text-[#008069] hover:bg-white/90'}`}
                        >
                          <Sparkles aria-hidden className="size-4" />
                          <span>{chatAi.paused ? 'AI paused' : 'AI on'}</span>
                          <span className="sr-only">
                            {chatAi.paused
                              ? ': resume AI replies in this chat'
                              : ': pause AI replies in this chat'}
                          </span>
                        </RunButton>
                      ) : null}
                      {canReply && window?.open ? (
                        <RunButton
                          action={sendChatMenuAction.bind(null, slug, selected)}
                          className="inline-flex items-center gap-1.5 rounded-full bg-white/15 px-3 py-1.5 text-sm hover:bg-white/25"
                        >
                          <List aria-hidden className="size-4" />
                          <span className="hidden sm:inline">Send menu</span>
                          <span className="sr-only sm:hidden">Send the chat menu</span>
                        </RunButton>
                      ) : null}
                      {canReply && helpdesk ? (
                        <CreateTicketButton appName={HELPDESK_INFO[helpdesk].name} />
                      ) : null}
                      <Link
                        href={`/w/${slug}/audience/${selected}`}
                        className="inline-flex items-center gap-1.5 rounded-full bg-white/15 px-3 py-1.5 text-sm hover:bg-white/25"
                      >
                        <UserRound aria-hidden className="size-4" />
                        <span className="hidden sm:inline">Profile</span>
                      </Link>
                    </span>
                  }
                />
                <ContactCalls calls={calls} logHref={`/w/${slug}/inbox/calls`} />
                {(canReply && helpdesk) || tickets.length ? (
                  <TicketStrip
                    key={selected}
                    appName={helpdesk ? HELPDESK_INFO[helpdesk].name : null}
                    action={
                      canReply && helpdesk ? createTicketAction.bind(null, slug, selected) : null
                    }
                    tickets={tickets.map((t) => ({
                      id: t.id,
                      externalId: t.externalId,
                      subject: t.subject,
                      status: t.status,
                      url: t.url,
                      appName: HELPDESK_INFO[t.app].name,
                    }))}
                  />
                ) : null}
                {ai?.enabled || memories.length ? (
                  <details className="border-b border-border bg-wa-panel px-4 py-2 text-sm">
                    <summary className="cursor-pointer text-fg-muted">
                      <Sparkles aria-hidden className="mr-1 inline size-3.5" />
                      {chatAi?.paused && chatAi.pausedUntil
                        ? `AI paused in this chat${chatAi.handoffReason ? ` (${chatAi.handoffReason})` : ''}. `
                        : ''}
                      What {ai?.assistantName ?? 'the assistant'} remembers ({memories.length})
                    </summary>
                    <div className="mt-2 max-w-xl">
                      <MemoryPanel
                        memories={memories}
                        addAction={addMemoryAction.bind(null, slug, selected)}
                        deleteAction={deleteMemoryAction.bind(null, slug, selected)}
                        canEdit={canReply}
                      />
                    </div>
                  </details>
                ) : null}
                {pay && (pay.settings.enabled || payRequests.length) ? (
                  <details
                    className="border-b border-border bg-wa-panel px-4 py-2 text-sm"
                    open={openPay || undefined}
                    data-testid="chat-payments"
                  >
                    <summary className="cursor-pointer text-fg-muted">
                      <IndianRupee aria-hidden className="mr-1 inline size-3.5" />
                      Payments in WhatsApp
                      {payRequests.length ? ` (${payRequests.length})` : ''}
                      {payRequests.some((r) => r.status === 'pending')
                        ? ' · waiting for payment'
                        : ''}
                    </summary>
                    <div className="mt-2 grid max-w-3xl gap-4 lg:grid-cols-2">
                      {pay.settings.enabled ? (
                        <div className="rounded-lg bg-bg p-3">
                          <p className="mb-2 font-medium">Request payment</p>
                          <PayRequestPanel
                            actions={{
                              send: requestPaymentAction.bind(null, slug, selected),
                              orders: pay.orders,
                              windowOpen: pay.windowOpen,
                              hasTemplate: Boolean(pay.template),
                            }}
                          />
                        </div>
                      ) : (
                        <p className="text-fg-muted">
                          Payments in WhatsApp are switched off.{' '}
                          <Link
                            href={`/w/${slug}/settings/payments`}
                            className="text-primary underline"
                          >
                            Settings → Payments
                          </Link>
                        </p>
                      )}
                      <PayRequestList
                        requests={payRequests.map((r) => payView(r, slug))}
                        move={updateOrderStatusAction.bind(null, slug)}
                        {...(offerSimulate
                          ? { simulate: simulatePaymentAction.bind(null, slug) }
                          : {})}
                      />
                    </div>
                  </details>
                ) : null}
                <div className="wa-wall flex-1 overflow-y-auto">
                  <WaConversation
                    {...(ig
                      ? { channelLabel: contact?.phone ? 'Instagram and WhatsApp' : 'Instagram' }
                      : {})}
                    mediaBase={`/w/${slug}/media`}
                    items={timeline.items}
                    {...(copilot ? { translations: copilot.translations } : {})}
                    empty={<WaNote>No messages with this customer yet.</WaNote>}
                    sentActions={(m) => {
                      const r = retries[m.id];
                      if (!r) return null;
                      return r.ok ? (
                        <RetryMessageButton
                          action={retryInboxMessageAction.bind(null, slug, m.id)}
                        />
                      ) : r.why ? (
                        <span className="px-2 text-xs text-fg-subtle">{r.why}</span>
                      ) : null;
                    }}
                    noteActions={(n) =>
                      canReply && (n.authorId === user.id || canAdmin) ? (
                        <RunButton
                          action={deleteNoteAction.bind(null, slug, n.id)}
                          confirm="Delete this note?"
                          className="grid size-6 place-items-center rounded text-fg-subtle hover:bg-black/5 hover:text-danger"
                        >
                          <Trash2 aria-hidden className="size-3.5" />
                          <span className="sr-only">Delete note</span>
                        </RunButton>
                      ) : null
                    }
                  />
                  <ScrollToBottom signal={`${selected}:${timeline.items.length}`} />
                </div>
                <WaComposer
                  action={sendReplyAction.bind(null, slug, selected)}
                  {...(ig ? {} : { attachAction: sendMediaAction.bind(null, slug, selected) })}
                  locked={locked}
                  noteAction={canReply ? addNoteAction.bind(null, slug, selected) : undefined}
                  savedReplies={savedReplies}
                  firstName={contact?.firstName ?? null}
                  {...(copilot?.enabled
                    ? {
                        copilot: {
                          enabled: copilot.enabled,
                          usedToday: copilot.usedToday,
                          dailyCap: copilot.dailyCap,
                          agentLanguage: copilot.agentLanguage,
                          autoTranslate: copilot.autoTranslate,
                          customerLanguage: copilot.customerLanguage,
                          untranslated: copilot.untranslated,
                          draftBlocked: copilot.draftBlocked,
                          draft: copilotDraftAction.bind(null, slug, selected),
                          summarise: copilotSummaryAction.bind(null, slug, selected),
                          translateOut: copilotTranslateOutAction.bind(null, slug, selected),
                          improve: copilotImproveAction.bind(null, slug, selected),
                          translateIn: copilotTranslateInAction.bind(null, slug, selected),
                          setLanguage: setAgentLanguageAction.bind(null, slug),
                        },
                      }
                    : {})}
                  {...(canReply && !ig
                    ? {
                        products: {
                          search: searchProductsAction.bind(null, slug, selected),
                          send: sendProductsAction.bind(null, slug, selected),
                        },
                        forms: {
                          forms: forms.map((f) => ({
                            id: f.id,
                            name: f.name,
                            cta: f.cta,
                            body: f.body,
                          })),
                          send: sendFormAction.bind(null, slug, selected),
                          href: `/w/${slug}/templates/forms`,
                        },
                      }
                    : {})}
                  windowNote={
                    ig && window?.open
                      ? window.humanAgent
                        ? 'More than 24 hours since they wrote: Instagram lets a person on your team reply for up to 7 days. Text only.'
                        : 'Replies go to their Instagram DMs within about a minute. Text only, up to 1,000 characters.'
                      : window?.open
                        ? 'Replies inside the 24-hour window arrive within about a minute. Each number gets 1,000 free a month; after that Meta charges a small fee.'
                        : null
                  }
                />
              </>
            ) : (
              <div className="wa-wall grid flex-1 place-items-center border-b-[6px] border-wa-accent p-8 text-center">
                <div className="max-w-md rounded-2xl bg-bg/85 p-8 shadow-lg backdrop-blur">
                  <span className="mx-auto grid size-20 place-items-center rounded-full bg-gradient-to-br from-[#25d366] to-[#128c7e] text-white shadow-md">
                    <MessageCircleMore aria-hidden className="size-10" />
                  </span>
                  <h2 className="mt-5 text-h3 font-semibold">Your WhatsApp inbox</h2>
                  <p className="mt-2 text-sm text-fg-muted">
                    Pick a chat to see every message, button tap and order in one place. You can
                    reply for free for 24 hours after a customer writes.
                  </p>
                  <p className="mt-4 inline-flex items-center gap-1.5 text-xs text-fg-subtle">
                    <ShieldCheck aria-hidden className="size-4" />
                    Opt-outs (STOP) take effect at once.
                  </p>
                </div>
              </div>
            )}
          </section>
        </div>

        <section aria-labelledby="team-inbox-title" className="space-y-3">
          <h2 id="team-inbox-title" className="text-h4 font-semibold">
            Team inbox
          </h2>
          <div className="grid gap-6 lg:grid-cols-2">
            <section
              aria-labelledby="assign-title"
              className="space-y-4 rounded-lg border border-border bg-surface p-5"
              data-testid="team-inbox-settings"
            >
              <h3 id="assign-title" className="font-semibold">
                Assigning chats and reply target
              </h3>
              <InboxSettingsForm
                action={saveInboxSettingsAction.bind(null, slug)}
                autoAssign={inboxSettings.autoAssign}
                firstReplyMinutes={inboxSettings.firstReplyMinutes}
                canEdit={can(membership.role, 'workspace.settings.edit')}
              />
              <div>
                <h4 className="flex items-center gap-1.5 text-sm font-medium">
                  <Users aria-hidden className="size-4" />
                  Who takes chats
                </h4>
                <ul className="mt-2 divide-y divide-border text-sm" aria-label="Teammates">
                  {members.map((m) => (
                    <li key={m.userId} className="flex items-center gap-3 py-2">
                      <Avatar name={m.name} size={28} />
                      <span className="min-w-0 flex-1">
                        <span className="font-medium">{m.name}</span>
                        {m.userId === user.id ? (
                          <span className="text-fg-subtle"> (you)</span>
                        ) : null}
                        <span className="block text-xs text-fg-muted">
                          {m.openChats} open {m.openChats === 1 ? 'chat' : 'chats'} · {m.role}
                        </span>
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs font-medium ${m.available ? 'bg-success-bg text-success' : 'bg-surface-2 text-fg-muted'}`}
                      >
                        {m.available ? 'Taking chats' : 'Away'}
                      </span>
                      {canReply && (m.userId === user.id || canAdmin) ? (
                        <RunButton
                          action={setAvailabilityAction.bind(null, slug, !m.available, m.userId)}
                          className="min-h-9 rounded-md px-3 text-sm font-medium text-primary hover:bg-surface-2"
                        >
                          {m.available ? 'Set away' : 'Set available'}
                          <span className="sr-only"> for {m.name}</span>
                        </RunButton>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            </section>
            <section
              aria-labelledby="saved-title"
              className="space-y-4 rounded-lg border border-border bg-surface p-5"
            >
              <h3 id="saved-title" className="font-semibold">
                Saved replies ({savedReplies.length})
              </h3>
              <p className="text-sm text-fg-muted">
                Answers your team sends often. In a chat, type / and pick one, or use the saved
                replies button next to the message box.
              </p>
              {savedReplies.length ? (
                <ul className="divide-y divide-border" aria-label="Saved replies list">
                  {savedReplies.map((r) => (
                    <SavedReplyRow
                      key={r.id}
                      reply={r}
                      action={saveSavedReplyAction.bind(null, slug, r.id)}
                      canEdit={canReply}
                      remove={
                        <RunButton
                          action={deleteSavedReplyAction.bind(null, slug, r.id)}
                          confirm={`Delete /${r.shortcut}?`}
                          className="min-h-9 rounded-md px-3 text-sm font-medium text-danger hover:bg-surface-2"
                        >
                          Delete
                        </RunButton>
                      }
                    />
                  ))}
                </ul>
              ) : null}
              {canReply ? (
                <details open={!savedReplies.length}>
                  <summary className="cursor-pointer text-sm font-medium text-primary">
                    Add a saved reply
                  </summary>
                  <div className="mt-3">
                    <SavedReplyForm action={saveSavedReplyAction.bind(null, slug, null)} />
                  </div>
                </details>
              ) : null}
            </section>
          </div>
        </section>

        <section aria-labelledby="inbox-settings-title" className="space-y-3">
          <h2 id="inbox-settings-title" className="text-h4 font-semibold">
            Keywords and automatic replies
          </h2>
          <div className="grid gap-6 lg:grid-cols-2">
            {keywords.length ? (
              <section
                aria-labelledby="keywords-title"
                className="space-y-4 rounded-lg border border-border bg-surface p-5"
              >
                <h2 id="keywords-title" className="font-semibold">
                  Opt-out and opt-in keywords
                </h2>
                <p className="text-sm text-fg-muted">
                  Single words count only when they are the whole message, so “don’t stop my
                  delivery” never opts anyone out. Capitals, spaces and punctuation are ignored.
                </p>
                <details>
                  <summary className="cursor-pointer text-sm font-medium text-primary">
                    Built-in keywords ({builtIn.length})
                  </summary>
                  <ul className="mt-2 space-y-1 text-sm">
                    {(['optout_all', 'optout_marketing', 'optin_marketing'] as const).map((a) => (
                      <li key={a}>
                        <span className="font-medium">{ACTION_TEXT[a]}:</span>{' '}
                        {builtIn
                          .filter((k) => k.action === a)
                          .map((k) => (k.matchType === 'prefix' ? `${k.pattern}…` : k.pattern))
                          .join(', ')}
                      </li>
                    ))}
                  </ul>
                </details>
                {custom.length ? (
                  <ul className="divide-y divide-border text-sm" aria-label="Your keywords">
                    {custom.map((k) => (
                      <li key={k.id} className="flex items-center gap-3 py-2">
                        <span className="flex-1">
                          <span className="font-medium">
                            {k.matchType === 'prefix' ? `${k.pattern}…` : k.pattern}
                          </span>{' '}
                          <span className="text-fg-muted">— {ACTION_TEXT[k.action]}</span>
                        </span>
                        {canManageKeywords && k.id ? (
                          <ActionButton
                            action={deleteKeywordAction.bind(null, slug, k.id)}
                            label="Remove"
                            tone="danger"
                          />
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {canManageKeywords ? (
                  <AddKeywordForm action={addKeywordAction.bind(null, slug)} />
                ) : null}
              </section>
            ) : null}

            {autoReplies ? (
              <section
                aria-labelledby="auto-replies-title"
                className="space-y-3 rounded-lg border border-border bg-surface p-5"
              >
                <h2 id="auto-replies-title" className="font-semibold">
                  Confirmation replies
                </h2>
                <p className="text-sm text-fg-muted">
                  When a keyword changes someone’s consent, we reply once on WhatsApp so they know
                  it worked. It is a customer-care reply inside the 24-hour window their message
                  opened: free up to 1,000 a month per number, then charged by Meta.
                </p>
                <AutoRepliesForm
                  action={saveAutoRepliesAction.bind(null, slug)}
                  enabled={autoReplies.enabled}
                  texts={autoReplies.texts}
                  defaults={autoReplies.defaults}
                  canEdit={canManageKeywords}
                />
              </section>
            ) : null}

            {offerSimulate ? (
              <section
                aria-labelledby="simulate-title"
                className="space-y-3 rounded-lg border border-border bg-surface p-5"
              >
                <h2 id="simulate-title" className="font-semibold">
                  Try it with the test number
                </h2>
                <p className="text-sm text-fg-muted">
                  Pretend a customer replied. It is processed exactly like a real reply, so opt-outs
                  change their consent.
                </p>
                <SimulateReplyForm action={simulateReplyAction.bind(null, slug)} />
                {simForm && contact?.phone ? (
                  <div className="border-t border-border pt-3">
                    <SimulateFormPanel
                      formName={simForm.name}
                      fields={simForm.definition.pages.flatMap((p) => p.fields)}
                      submit={simulateFormAction.bind(null, slug, contact.phone)}
                    />
                  </div>
                ) : null}
              </section>
            ) : null}
          </div>
        </section>
      </main>
    </>
  );
}
