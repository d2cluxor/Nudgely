'use server';

import { revalidatePath } from 'next/cache';
import { whatsAppProviderFor } from '@nudgely/adapters';
import {
  validateCallingSettings,
  type CallingSettings,
  type CallStatus,
  type WeekDay,
} from '@nudgely/core';
import {
  CallError,
  answerCall,
  callState,
  declineCall,
  hangUpCall,
  requestCallPermission,
  saveCallingSettings,
  simulateCustomerAnswer,
  simulateCustomerHangUp,
  simulateInboundCall,
  simulatePermissionReply,
  startCall,
  testPhoneCalls,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { sandboxChannelEnabled } from '@/lib/flags';
import { credentialVault } from '@/lib/keys';
import { membershipUnlessViewAs, requireMembership, verificationBlock } from '@/lib/session';

/** Every call action answers with this: never throws, so the browser can show plain words. */
export type CallActionResult<T = unknown> =
  ({ ok: true } & T) | { ok: false; error: string; code?: string };

export type CallStateView = {
  id: string;
  status: CallStatus;
  direction: 'inbound' | 'outbound';
  answerSdp: string | null;
  answeredAt: Date | null;
  endedAt: Date | null;
  durationSeconds: number | null;
  endReason: string | null;
};

export type TestPhoneCall = {
  id: string;
  direction: 'inbound' | 'outbound';
  status: CallStatus;
  phone: string | null;
  offerSdp: string | null;
  answerSdp: string | null;
};

/** Calls reach customers: never from a Nudgely support view-as session, in any mode (109). */
const VIEW_AS_NO_CALLS = {
  ok: false as const,
  code: 'view_as',
  error: "Staff can't call a brand's customers. Ask the brand's team to call.",
};
async function viewAsCannotCall(slug: string): Promise<boolean> {
  return (await membershipUnlessViewAs(slug)) === null;
}

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

const MAX_SDP = 16_000;

function fail(err: unknown): { ok: false; error: string; code?: string } {
  if (err instanceof CallError) {
    if (err.code === 'busy')
      return {
        ok: false,
        code: 'busy',
        error: 'Someone else on your team already answered this call.',
      };
    if (err.code === 'gone')
      return { ok: false, code: 'gone', error: err.message || 'This call has already ended.' };
    return { ok: false, code: err.code, error: err.message };
  }
  if (err instanceof Error && err.name === 'ForbiddenError')
    return { ok: false, code: 'forbidden', error: 'Your role cannot do this.' };
  console.error('call action failed', err);
  return { ok: false, error: 'Something went wrong. Please try again.' };
}

const bad = (error: string) => ({ ok: false as const, code: 'invalid', error });
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;
const isSdp = (v: unknown): v is string =>
  typeof v === 'string' && v.includes('v=0') && v.length <= MAX_SDP;

// ---------------------------------------------------------------------------
// Agent calls
// ---------------------------------------------------------------------------

export async function answerCallAction(
  slug: string,
  callId: string,
  answerSdp: string,
): Promise<CallActionResult> {
  if (await viewAsCannotCall(slug)) return VIEW_AS_NO_CALLS;
  if (!isId(callId) || !isSdp(answerSdp)) return bad('Could not set up the call audio.');
  try {
    const actor = await actorFor(slug);
    await answerCall(appPool(), credentialVault(), actor, callId, answerSdp, whatsAppProviderFor);
    return { ok: true };
  } catch (err) {
    return fail(err);
  }
}

export async function declineCallAction(slug: string, callId: string): Promise<CallActionResult> {
  if (!isId(callId)) return bad('Unknown call.');
  try {
    const actor = await actorFor(slug);
    await declineCall(appPool(), credentialVault(), actor, callId, whatsAppProviderFor);
    return { ok: true };
  } catch (err) {
    return fail(err);
  }
}

export async function hangUpCallAction(slug: string, callId: string): Promise<CallActionResult> {
  if (!isId(callId)) return bad('Unknown call.');
  try {
    const actor = await actorFor(slug);
    await hangUpCall(appPool(), credentialVault(), actor, callId, whatsAppProviderFor);
    revalidatePath(`/w/${slug}/inbox`);
    return { ok: true };
  } catch (err) {
    return fail(err);
  }
}

export async function startCallAction(
  slug: string,
  contactId: string,
  offerSdp: string,
): Promise<CallActionResult<{ id: string }>> {
  if (await viewAsCannotCall(slug)) return VIEW_AS_NO_CALLS;
  if (!isId(contactId) || !isSdp(offerSdp)) return bad('Could not set up the call audio.');
  const blocked = await verificationBlock(slug);
  if (blocked) return { ok: false, code: 'verify', error: blocked };
  try {
    const actor = await actorFor(slug);
    const r = await startCall(
      appPool(),
      credentialVault(),
      actor,
      contactId,
      offerSdp,
      whatsAppProviderFor,
    );
    return { ok: true, id: r.id };
  } catch (err) {
    return fail(err);
  }
}

export async function callStateAction(
  slug: string,
  callId: string,
): Promise<CallActionResult<{ call: CallStateView }>> {
  if (!isId(callId)) return bad('Unknown call.');
  try {
    const actor = await actorFor(slug);
    const c = await callState(appPool(), actor, callId);
    return {
      ok: true,
      call: {
        id: c.id,
        status: c.status,
        direction: c.direction,
        answerSdp: c.answerSdp,
        answeredAt: c.answeredAt,
        endedAt: c.endedAt,
        durationSeconds: c.durationSeconds,
        endReason: c.endReason,
      },
    };
  } catch (err) {
    return fail(err);
  }
}

export async function requestCallPermissionAction(
  slug: string,
  contactId: string,
): Promise<CallActionResult> {
  if (await viewAsCannotCall(slug)) return VIEW_AS_NO_CALLS;
  if (!isId(contactId)) return bad('Unknown customer.');
  const blocked = await verificationBlock(slug);
  if (blocked) return { ok: false, code: 'verify', error: blocked };
  try {
    const actor = await actorFor(slug);
    await requestCallPermission(appPool(), actor, contactId);
    revalidatePath(`/w/${slug}/inbox`);
    return { ok: true };
  } catch (err) {
    return fail(err);
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const DAYS: readonly WeekDay[] = [
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
  'SUNDAY',
];
const str = (v: unknown, max = 40) => (typeof v === 'string' ? v.slice(0, max) : '');

/** Shapes untrusted browser input; the db validates and normalises the values themselves. */
function coerceSettings(raw: unknown): CallingSettings | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const h = (r.hours && typeof r.hours === 'object' ? r.hours : {}) as Record<string, unknown>;
  const weekly = Array.isArray(h.weekly) ? h.weekly.slice(0, 21) : [];
  const holidays = Array.isArray(h.holidays) ? h.holidays.slice(0, 40) : [];
  const countries = Array.isArray(r.callButtonCountries) ? r.callButtonCountries.slice(0, 50) : [];
  return {
    enabled: r.enabled === true,
    callButtonVisible: r.callButtonVisible === true,
    callButtonCountries: countries
      .map((c) => str(c, 2).toUpperCase())
      .filter((c) => /^[A-Z]{2}$/.test(c)),
    hours: {
      enabled: h.enabled === true,
      timezone: 'Asia/Kolkata',
      weekly: weekly
        .map((w) => (w && typeof w === 'object' ? (w as Record<string, unknown>) : {}))
        .filter((w) => DAYS.includes(w.day as WeekDay))
        .map((w) => ({ day: w.day as WeekDay, open: str(w.open, 5), close: str(w.close, 5) })),
      holidays: holidays
        .map((x) => (x && typeof x === 'object' ? (x as Record<string, unknown>) : {}))
        .map((x) => ({ date: str(x.date, 10), start: str(x.start, 5), end: str(x.end, 5) })),
    },
    callbackPermission: r.callbackPermission === true,
  };
}

export async function saveCallingSettingsAction(
  slug: string,
  settings: CallingSettings,
): Promise<CallActionResult> {
  const clean = coerceSettings(settings);
  if (!clean) return bad('Could not read the settings. Reload the page and try again.');
  try {
    // Plain-English problems (times, holidays) before we touch the database or Meta.
    validateCallingSettings(clean);
  } catch (err) {
    return bad(err instanceof Error ? err.message : 'Check the calling hours and try again.');
  }
  try {
    const actor = await actorFor(slug);
    await saveCallingSettings(appPool(), credentialVault(), actor, clean, whatsAppProviderFor);
    revalidatePath(`/w/${slug}/settings/channels`);
    revalidatePath(`/w/${slug}/inbox`);
    return { ok: true };
  } catch (err) {
    return fail(err);
  }
}

// ---------------------------------------------------------------------------
// Test phone (sandbox numbers only)
// ---------------------------------------------------------------------------

const SANDBOX_OFF = {
  ok: false as const,
  code: 'invalid',
  error: 'Test numbers are turned off on this server.',
};

export async function simulateInboundCallAction(
  slug: string,
  input: { phone: string; name?: string; offerSdp: string },
): Promise<CallActionResult<{ id: string }>> {
  if (!sandboxChannelEnabled()) return SANDBOX_OFF;
  const phone = str(input?.phone, 20).trim();
  const name = str(input?.name, 80).trim();
  if (!phone) return bad('Type the customer’s phone number first.');
  if (!isSdp(input?.offerSdp)) return bad('Could not set up the call audio.');
  try {
    const actor = await actorFor(slug);
    const r = await simulateInboundCall(appPool(), actor, {
      phone,
      ...(name ? { name } : {}),
      offerSdp: input.offerSdp,
    });
    return { ok: true, id: r.id };
  } catch (err) {
    return fail(err);
  }
}

export async function testPhoneCallsAction(
  slug: string,
): Promise<CallActionResult<{ calls: TestPhoneCall[] }>> {
  if (await viewAsCannotCall(slug)) return VIEW_AS_NO_CALLS;
  if (!sandboxChannelEnabled()) return SANDBOX_OFF;
  try {
    const actor = await actorFor(slug);
    const calls = await testPhoneCalls(appPool(), actor);
    return {
      ok: true,
      calls: calls.map((c) => ({
        id: c.id,
        direction: c.direction,
        status: c.status,
        phone: c.phone,
        offerSdp: c.offerSdp,
        answerSdp: c.answerSdp,
      })),
    };
  } catch (err) {
    return fail(err);
  }
}

export async function simulateCustomerAnswerAction(
  slug: string,
  callId: string,
  answerSdp: string,
): Promise<CallActionResult> {
  if (!sandboxChannelEnabled()) return SANDBOX_OFF;
  if (!isId(callId) || !isSdp(answerSdp)) return bad('Could not set up the call audio.');
  try {
    const actor = await actorFor(slug);
    await simulateCustomerAnswer(appPool(), actor, callId, answerSdp);
    return { ok: true };
  } catch (err) {
    return fail(err);
  }
}

export async function simulateCustomerHangUpAction(
  slug: string,
  callId: string,
): Promise<CallActionResult> {
  if (!sandboxChannelEnabled()) return SANDBOX_OFF;
  if (!isId(callId)) return bad('Unknown call.');
  try {
    const actor = await actorFor(slug);
    await simulateCustomerHangUp(appPool(), actor, callId);
    return { ok: true };
  } catch (err) {
    return fail(err);
  }
}

export async function simulatePermissionReplyAction(
  slug: string,
  input: { phone: string; accept: boolean; permanent?: boolean },
): Promise<CallActionResult> {
  if (!sandboxChannelEnabled()) return SANDBOX_OFF;
  const phone = str(input?.phone, 20).trim();
  if (!phone) return bad('Type the customer’s phone number first.');
  try {
    const actor = await actorFor(slug);
    await simulatePermissionReply(appPool(), actor, {
      phone,
      accept: input.accept === true,
      permanent: input.permanent === true,
    });
    revalidatePath(`/w/${slug}/inbox`);
    return { ok: true };
  } catch (err) {
    return fail(err);
  }
}
