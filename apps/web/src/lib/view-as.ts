import { maskEmail, maskPhone, type WorkspaceRole } from '@nudgely/core';

/**
 * Pure helpers for staff "view as brand" (migration 103). The database is the real wall (a write
 * guard trigger on every tenant table); these keep the web layer in step with it.
 */

/** Header the proxy sets to the page path, so view-as page views can be logged. */
export const PATH_HEADER = 'x-nudgely-path';

/**
 * The brand role a view-as session gets in the app's permission checks.
 * Read only → analyst: sees reports, campaigns, journeys and masked contacts, cannot send.
 * Make changes → admin: the database guard still blocks billing, credentials, keys, team,
 * exports, erasure and sending, and server actions in those areas refuse view-as outright.
 */
export function viewAsRole(effectiveMode: 'read' | 'write'): WorkspaceRole {
  return effectiveMode === 'write' ? 'admin' : 'analyst';
}

/** True when this request runs a server action (header from JS, or a no-JS form post). */
export function isActionRequest(h: { get(name: string): string | null }): boolean {
  if (h.get('next-action')) return true;
  const type = h.get('content-type') ?? '';
  return /multipart\/form-data|application\/x-www-form-urlencoded/i.test(type);
}

/** Whole minutes left (never below 0), rounded up so "ends in 1 min" shows until the end. */
export function minutesLeft(expiresAt: string | Date, now: number = Date.now()): number {
  const ms = new Date(expiresAt).getTime() - now;
  return ms <= 0 ? 0 : Math.ceil(ms / 60_000);
}

/** "Viewing as Ghee Co — read only — ends in 24 min". */
export function viewAsBannerText(
  brand: string,
  mode: 'read' | 'write',
  expiresAt: string | Date,
  now: number = Date.now(),
): string {
  const left = minutesLeft(expiresAt, now);
  const ends = left === 0 ? 'ending now' : `ends in ${left} min`;
  return `Viewing as ${brand} — ${mode === 'write' ? 'can make changes' : 'read only'} — ${ends}`;
}

/**
 * Digests the view-as errors carry. Next.js keeps an error's own `digest` (production hides the
 * message), so the brand error page can tell these apart from a real failure.
 */
export const VIEW_AS_DIGEST = {
  readOnly: 'NUDGELY_VIEW_AS_READ_ONLY',
  blocked: 'NUDGELY_VIEW_AS_BLOCKED',
  noSend: 'NUDGELY_VIEW_AS_NO_SEND',
} as const;

export class ViewAsBlockedError extends Error {
  readonly digest: string;
  constructor(
    message = 'Not available while Nudgely support is viewing this brand.',
    digest: string = VIEW_AS_DIGEST.blocked,
  ) {
    super(message);
    this.name = 'ViewAsBlocked';
    this.digest = digest;
  }
}

/** 109: the words shown when a view-as session tries to start sending to customers. */
export const VIEW_AS_NO_SEND_MESSAGE =
  "Staff can't start sending for a brand. Ask the brand to turn this on themselves.";

/** 109: make-changes mode tried something that would start sending to the brand's customers. */
export class ViewAsSendBlockedError extends ViewAsBlockedError {
  constructor() {
    super(VIEW_AS_NO_SEND_MESSAGE, VIEW_AS_DIGEST.noSend);
  }
}

/** 113: shown next to the publish button on a live journey during a view-as session. */
export const VIEW_AS_LIVE_PUBLISH_NOTE = "Saved as a draft. The brand's team publishes it.";

/**
 * 113: true when this request is a view-as session and the journey is on. Then a new version may
 * not be published onto it and a playbook update may not be applied (both change what customers
 * receive); editing and saving the draft stays allowed. Paused and draft journeys are not
 * affected: their new versions reach nobody until the brand turns them on.
 */
export function viewAsBlocksLiveJourneyChange(
  viewAs: unknown,
  status: string | null | undefined,
): boolean {
  return Boolean(viewAs) && status === 'active';
}

export type ViewAsErrorKind = 'read_only' | 'no_send' | 'blocked';

/**
 * Which friendly card the brand error page shows (null = the normal error page). Read only: any
 * error is most likely a refused change. Make changes: only errors marked as view-as refusals
 * (digest in production, name/message in development, SQLSTATE NV001-NV003 from the guard).
 */
export function viewAsErrorKind(
  error: unknown,
  mode: 'read' | 'write' | null,
): ViewAsErrorKind | null {
  if (!mode) return null;
  const e = (error ?? {}) as { digest?: unknown; message?: unknown; code?: unknown };
  const digest = typeof e.digest === 'string' ? e.digest : '';
  const message = typeof e.message === 'string' ? e.message : '';
  const code = typeof e.code === 'string' ? e.code : '';
  if (
    digest === VIEW_AS_DIGEST.noSend ||
    code === 'NV003' ||
    /view_as_no_send|can't start sending/i.test(message)
  )
    return 'no_send';
  if (mode === 'read') return 'read_only';
  if (
    digest === VIEW_AS_DIGEST.blocked ||
    digest === VIEW_AS_DIGEST.readOnly ||
    code === 'NV001' ||
    code === 'NV002' ||
    /view_as_(blocked|read_only|ended)|while Nudgely support is viewing/i.test(message)
  )
    return 'blocked';
  return null;
}

/** 109: what a view-as session may see in the inbox, from the brand's switches. */
export interface ViewAsInboxSwitches {
  inbox: boolean;
  inboxContacts: boolean;
  /** 113: this staff member's level may read brand chats (owner, developer, support; not sales). */
  staffInbox: boolean;
}

/** 113: why the inbox is hidden from a view-as session. */
export type InboxHiddenReason = 'brand' | 'staff_level';

export type InboxAccess =
  | { kind: 'member' }
  | { kind: 'hidden'; reason: InboxHiddenReason }
  | {
      kind: 'support';
      /** Role used to read chats (has timeline.read, so customers' messages show). */
      readRole: WorkspaceRole;
      /** Role used to read the contact profile: analyst masks phone and email. */
      profileRole: WorkspaceRole;
      /** Role for every button and form on the page: analyst, so nothing can be sent or changed. */
      uiRole: WorkspaceRole;
      maskContacts: boolean;
    };

/**
 * Inbox access for this request. Brand members: their own role decides. Nudgely support (any
 * mode): only when the brand turned on "Let support read the inbox" and the staff member is
 * owner, developer or support level (113: never sales), always read only (no replies, notes or
 * assignment), with phone numbers and emails masked unless the brand chose to show them.
 */
export function inboxAccess(viewAs: ViewAsInboxSwitches | null | undefined): InboxAccess {
  if (!viewAs) return { kind: 'member' };
  if (!viewAs.inbox) return { kind: 'hidden', reason: 'brand' };
  if (viewAs.staffInbox !== true) return { kind: 'hidden', reason: 'staff_level' };
  return {
    kind: 'support',
    readRole: 'support',
    profileRole: viewAs.inboxContacts ? 'support' : 'analyst',
    uiRole: 'analyst',
    maskContacts: !viewAs.inboxContacts,
  };
}

/** 113: the "inbox hidden" words for a view-as session. */
export function inboxHiddenText(reason: InboxHiddenReason): string {
  return reason === 'staff_level'
    ? "Sales staff can't open brand chats."
    : 'This brand has not let Nudgely support read its inbox. The owner can turn it on in Settings › Team › Access review.';
}

/** Masks the phone (and email) on chat-list rows when support may not see them. */
export function maskChatRows<T extends { phone: string | null; email?: string | null }>(
  rows: T[],
  mask: boolean,
): T[] {
  if (!mask) return rows;
  return rows.map((r) => ({
    ...r,
    phone: r.phone ? maskPhone(r.phone) : r.phone,
    ...(r.email ? { email: maskEmail(r.email) } : {}),
  }));
}
