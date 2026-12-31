'use server';

import { revalidatePath } from 'next/cache';
import { speechProvider } from '@nudgely/adapters';
import {
  VOICE_LANGUAGE_INFO,
  VOICE_LANGUAGES,
  type VoiceLanguage,
  type VoiceOutcome,
} from '@nudgely/core';
import {
  VoiceAgentError,
  endTestVoiceCall,
  runVoiceSampleScript,
  saveVoiceAgentSettings,
  startTestVoiceCall,
  testVoiceTurn,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership, requireRealMembership } from '@/lib/session';
import { voiceDeps } from '@/lib/voice-agent';

export type VoiceFormState = { error?: string; ok?: boolean };

function failure(err: unknown): string {
  if (err instanceof VoiceAgentError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot do this.';
  throw err;
}

/** Settings → Voice agent. The form sends the whole settings object as JSON. */
export async function saveVoiceAgentAction(
  slug: string,
  _prev: VoiceFormState,
  form: FormData,
): Promise<VoiceFormState> {
  // Outbound calls spend the brand's money and reach customers: no view-as changes.
  const { user, membership } = await requireRealMembership(slug);
  let input: unknown;
  try {
    input = JSON.parse(String(form.get('settings') ?? '{}'));
  } catch {
    return { error: 'The form could not be read. Reload the page and try again.' };
  }
  try {
    await saveVoiceAgentSettings(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      input,
    );
  } catch (err) {
    return { error: failure(err) };
  }
  revalidatePath(`/w/${slug}/settings/voice-agent`);
  return { ok: true };
}

async function actor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

export type TestStart = {
  error?: string;
  sessionId?: string;
  opening?: string;
  language?: VoiceLanguage;
  speechLanguage?: string;
  voice?: string;
};

export async function startVoiceTestAction(
  slug: string,
  purpose: string,
  language: string,
): Promise<TestStart> {
  try {
    return await startTestVoiceCall(appPool(), await actor(slug), { purpose, language });
  } catch (err) {
    return { error: failure(err) };
  }
}

export type TestTurn = {
  error?: string;
  say?: string;
  language?: VoiceLanguage;
  speechLanguage?: string;
  end?: boolean;
  action?: string;
  handover?: string;
};

export async function voiceTestTurnAction(
  slug: string,
  sessionId: string,
  text: string,
): Promise<TestTurn> {
  try {
    const r = await testVoiceTurn(
      appPool(),
      voiceDeps(),
      await actor(slug),
      sessionId,
      String(text ?? '').slice(0, 1000),
    );
    return r;
  } catch (err) {
    return { error: failure(err) };
  }
}

export async function endVoiceTestAction(
  slug: string,
  sessionId: string,
): Promise<{ outcome?: VoiceOutcome; summary?: string; error?: string }> {
  try {
    return (await endTestVoiceCall(appPool(), await actor(slug), sessionId)) ?? {};
  } catch (err) {
    return { error: failure(err) };
  }
}

export type SampleRun = Awaited<ReturnType<typeof runVoiceSampleScript>> & { error?: string };

export async function runVoiceSampleAction(
  slug: string,
  scriptId: string,
): Promise<SampleRun | { error: string }> {
  try {
    return await runVoiceSampleScript(appPool(), voiceDeps(), await actor(slug), scriptId);
  } catch (err) {
    return { error: failure(err) };
  }
}

/**
 * The agent's voice for a line of the test call: Sarvam's audio when SARVAM_API_KEY is set, else
 * null and the browser speaks it with its own voice.
 */
export async function speakVoiceAction(
  slug: string,
  text: string,
  language: string,
  voice: string,
): Promise<{ audio: string | null }> {
  await actor(slug);
  const speech = speechProvider();
  if (speech.name === 'sandbox') return { audio: null };
  const lang = (VOICE_LANGUAGES as readonly string[]).includes(language)
    ? (language as VoiceLanguage)
    : 'en';
  try {
    const out = await speech.synthesize({
      text: String(text).slice(0, 500),
      language: VOICE_LANGUAGE_INFO[lang].speech,
      voice: String(voice).slice(0, 40),
    });
    return { audio: `data:${out.mime};base64,${Buffer.from(out.audio).toString('base64')}` };
  } catch {
    return { audio: null };
  }
}
