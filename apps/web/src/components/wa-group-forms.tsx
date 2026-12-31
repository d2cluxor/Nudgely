'use client';

import { useActionState, useState } from 'react';
import { ImagePlus, Link2, Paperclip, Send, UserPlus } from 'lucide-react';
import {
  GROUP_DESCRIPTION_MAX,
  GROUP_MAX_PARTICIPANTS,
  GROUP_PURPOSES,
  GROUP_PURPOSE_INFO,
  GROUP_SUBJECT_MAX,
  type GroupPurpose,
} from '@nudgely/core';
import type { GroupFormState } from '@/app/wa-group-actions';

type Action = (prev: GroupFormState, form: FormData) => Promise<GroupFormState>;

const input = 'mt-1 block min-h-10 w-full rounded-md border border-border-input bg-bg px-3 text-sm';
const area = 'mt-1 block w-full rounded-md border border-border-input bg-bg px-3 py-2 text-sm';
const label = 'block text-sm font-medium';
const primary =
  'inline-flex min-h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60';

function Notice({ state }: { state: GroupFormState }) {
  if (state.error)
    return (
      <p role="alert" className="text-sm text-danger">
        {state.error}
      </p>
    );
  if (state.ok)
    return (
      <p role="status" className="text-sm text-success">
        {state.message ?? 'Done.'}
      </p>
    );
  return null;
}

interface NumberOption {
  id: string;
  name: string;
  phone: string | null;
  sandbox: boolean;
  blocked: string | null;
}
interface TemplateOption {
  id: string;
  name: string;
  language: string;
  category: string;
}

export function CreateGroupForm({
  action,
  numbers,
  templates,
}: {
  action: Action;
  numbers: NumberOption[];
  templates: TemplateOption[];
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [purpose, setPurpose] = useState<GroupPurpose>(
    (state.values?.purpose as GroupPurpose) || 'vip',
  );
  const info = GROUP_PURPOSE_INFO[purpose];
  const usable = numbers.filter((n) => !n.blocked);
  return (
    <form action={formAction} className="space-y-4" data-testid="create-group-form">
      <fieldset>
        <legend className={label}>What is the group for?</legend>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          {GROUP_PURPOSES.map((p) => (
            <label
              key={p}
              className={`flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2 text-sm ${purpose === p ? 'border-primary bg-primary/5' : 'border-border'}`}
            >
              <input
                type="radio"
                name="purpose"
                value={p}
                checked={purpose === p}
                onChange={() => setPurpose(p)}
                className="mt-1"
              />
              <span>
                <span className="font-medium">{GROUP_PURPOSE_INFO[p].label}</span>
                {GROUP_PURPOSE_INFO[p].hint ? (
                  <span className="block text-fg-muted">{GROUP_PURPOSE_INFO[p].hint}</span>
                ) : null}
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <label className={label}>
        Group name
        <input
          key={`s-${purpose}`}
          name="subject"
          required
          maxLength={GROUP_SUBJECT_MAX}
          defaultValue={state.values?.subject || info.subject}
          className={input}
        />
      </label>
      <label className={label}>
        Description{' '}
        <span className="font-normal text-fg-muted">(members see it in the group info)</span>
        <textarea
          key={`d-${purpose}`}
          name="description"
          rows={3}
          maxLength={GROUP_DESCRIPTION_MAX}
          defaultValue={state.values?.description || info.description}
          className={area}
        />
      </label>
      <label className={label}>
        Group picture{' '}
        <span className="font-normal text-fg-muted">
          (optional: square JPG, at least 192 × 192, up to 5 MB)
        </span>
        <input name="picture" type="file" accept="image/jpeg" className="mt-1 block text-sm" />
      </label>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          name="joinApprovalMode"
          value="approval_required"
          defaultChecked={state.values?.joinApprovalMode === 'approval_required'}
          className="mt-1"
        />
        <span>
          Approve each person before they join
          <span className="block text-fg-muted">
            Good for paid workshops and VIP groups. You cannot change this after the group is
            created.
          </span>
        </span>
      </label>
      <label className={label}>
        WhatsApp number
        <select
          name="channelAccountId"
          defaultValue={state.values?.channelAccountId || usable[0]?.id}
          className={input}
        >
          {numbers.map((n) => (
            <option key={n.id} value={n.id} disabled={!!n.blocked}>
              {n.name}
              {n.phone ? ` (${n.phone})` : ''}
              {n.sandbox ? ' · test number' : ''}
              {n.blocked ? ' · not available' : ''}
            </option>
          ))}
        </select>
      </label>
      {templates.length ? (
        <label className={label}>
          Invite template{' '}
          <span className="font-normal text-fg-muted">
            (optional, for sending the invite link 1:1)
          </span>
          <select name="inviteTemplateId" defaultValue="" className={input}>
            <option value="">Choose later</option>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ({t.language}, {t.category})
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <p className="text-sm text-fg-muted">
        Up to {GROUP_MAX_PARTICIPANTS} people per group (WhatsApp’s current limit). People join only
        with the invite link, by their own choice.
      </p>
      <Notice state={state} />
      <button type="submit" disabled={pending || !usable.length} className={primary}>
        <UserPlus aria-hidden className="size-4" />
        {pending ? 'Creating…' : 'Create group'}
      </button>
    </form>
  );
}

export function GroupSettingsForm({
  action,
  subject,
  description,
  inviteTemplateId,
  templates,
}: {
  action: Action;
  subject: string;
  description: string;
  inviteTemplateId: string | null;
  templates: TemplateOption[];
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3">
      <label className={label}>
        Group name
        <input
          name="subject"
          required
          maxLength={GROUP_SUBJECT_MAX}
          defaultValue={subject}
          className={input}
        />
      </label>
      <label className={label}>
        Description
        <textarea
          name="description"
          rows={3}
          maxLength={GROUP_DESCRIPTION_MAX}
          defaultValue={description}
          className={area}
        />
      </label>
      <label className={label}>
        New picture{' '}
        <span className="font-normal text-fg-muted">
          (square JPG, 192 × 192 or larger, up to 5 MB)
        </span>
        <input name="picture" type="file" accept="image/jpeg" className="mt-1 block text-sm" />
      </label>
      <label className={label}>
        Invite template
        <select name="inviteTemplateId" defaultValue={inviteTemplateId ?? ''} className={input}>
          <option value="">None</option>
          {templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name} ({t.language}, {t.category})
            </option>
          ))}
        </select>
      </label>
      <Notice state={state} />
      <button type="submit" disabled={pending} className={primary}>
        <ImagePlus aria-hidden className="size-4" />
        {pending ? 'Saving…' : 'Save'}
      </button>
    </form>
  );
}

/** Post to the group (or reply in the inbox thread). Free text only while the group window is open. */
export function GroupComposer({
  action,
  templates,
  windowOpen,
  reply = false,
  costLines,
}: {
  action: Action;
  templates: TemplateOption[];
  windowOpen: boolean;
  reply?: boolean;
  /** "About ₹X to send to N members" per kind of post (Meta charges each member reached). */
  costLines?: { service: string; marketing: string; utility: string };
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const [mode, setMode] = useState<'text' | 'template'>(windowOpen ? 'text' : 'template');
  const [templateId, setTemplateId] = useState<string>(state.values?.templateId ?? '');
  const chosen = templates.find((t) => t.id === templateId);
  const costLine = !costLines
    ? null
    : mode === 'text'
      ? costLines.service
      : chosen
        ? chosen.category === 'marketing'
          ? costLines.marketing
          : costLines.utility
        : null;
  return (
    <form
      action={formAction}
      className="space-y-3"
      data-testid={reply ? 'group-reply' : 'group-post'}
    >
      {!reply ? (
        <div className="flex gap-4 text-sm">
          <label className="flex items-center gap-1.5">
            <input
              type="radio"
              name="type"
              value="text"
              checked={mode === 'text'}
              onChange={() => setMode('text')}
            />
            Message or file
          </label>
          <label className="flex items-center gap-1.5">
            <input
              type="radio"
              name="type"
              value="template"
              checked={mode === 'template'}
              onChange={() => setMode('template')}
            />
            Approved template
          </label>
        </div>
      ) : (
        <input type="hidden" name="type" value="text" />
      )}
      {mode === 'text' ? (
        <>
          {!windowOpen ? (
            <p className="rounded-md bg-warning-bg px-3 py-2 text-sm text-warning">
              No member has written in the last 24 hours, so WhatsApp only allows an approved
              template now.
            </p>
          ) : null}
          <textarea
            name="text"
            rows={reply ? 2 : 4}
            defaultValue={state.values?.text ?? ''}
            placeholder={
              reply
                ? 'Reply to the group…'
                : 'Write to the group. Links to your store work; we can count clicks.'
            }
            className={area}
          />
          <div className="flex flex-wrap items-center gap-4 text-sm">
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-primary">
              <Paperclip aria-hidden className="size-4" />
              Photo, video or PDF
              <input
                name="file"
                type="file"
                accept="image/jpeg,image/png,video/mp4,application/pdf"
                className="sr-only"
              />
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input type="checkbox" name="trackLinks" defaultChecked />
              <Link2 aria-hidden className="size-4" />
              Count clicks on links (turns them into short links)
            </label>
          </div>
        </>
      ) : (
        <label className={label}>
          Template
          <select
            name="templateId"
            value={templateId}
            onChange={(e) => setTemplateId(e.target.value)}
            className={input}
            required
          >
            <option value="" disabled>
              Choose an approved template
            </option>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ({t.language}, {t.category})
              </option>
            ))}
          </select>
          <span className="mt-1 block font-normal text-fg-muted">
            Templates with a first name cannot go to a group. Buttons other than links and quick
            replies are not allowed in groups. Each member it reaches is charged as one message.
          </span>
        </label>
      )}
      {costLine ? (
        <p className="text-sm text-fg-muted" data-testid="group-post-cost">
          {costLine}. Meta bills you for each member it reaches, at your normal WhatsApp rates; it
          counts in this month’s spend (Settings → Billing).
        </p>
      ) : null}
      <Notice state={state} />
      <button
        type="submit"
        disabled={pending || (mode === 'text' && !windowOpen)}
        className={primary}
      >
        <Send aria-hidden className="size-4" />
        {pending ? 'Sending…' : reply ? 'Reply' : 'Post to group'}
      </button>
    </form>
  );
}

export function GroupInviteForm({
  action,
  templates,
  segments,
  defaultTemplateId,
}: {
  action: Action;
  templates: TemplateOption[];
  segments: Array<{ id: string; name: string }>;
  defaultTemplateId: string | null;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form action={formAction} className="space-y-3" data-testid="group-invite">
      <label className={label}>
        Who to invite
        <select name="segmentId" defaultValue="" className={input} required>
          <option value="" disabled>
            Choose a segment
          </option>
          {segments.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      <label className={label}>
        Invite template
        <select name="templateId" defaultValue={defaultTemplateId ?? ''} className={input} required>
          <option value="" disabled>
            Choose an approved template
          </option>
          {templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name} ({t.language}, {t.category})
            </option>
          ))}
        </select>
        <span className="mt-1 block font-normal text-fg-muted">
          Use a website button to <code>https://chat.whatsapp.com/{'{{1}}'}</code> (we fill in the
          group’s code), or a variable whose sample says “invite link”. Meta’s Template Library also
          has a ready “group invite link” template.
        </span>
      </label>
      <p className="text-sm text-fg-muted">
        Only people who agreed to promotional WhatsApp messages get an invite. We skip anyone opted
        out, on the do-not-message list, in your holdout group, already in the group, invited in the
        last week or over your frequency cap. Nothing is sent during quiet hours.
      </p>
      <Notice state={state} />
      <button type="submit" disabled={pending} className={primary}>
        <UserPlus aria-hidden className="size-4" />
        {pending ? 'Sending…' : 'Send invites'}
      </button>
    </form>
  );
}

export function SimulateGroupForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, {});
  return (
    <form
      action={formAction}
      className="grid gap-2 sm:grid-cols-[1fr_1fr_2fr_auto_auto]"
      data-testid="group-simulate"
    >
      <input
        name="phone"
        placeholder="+919812345678"
        defaultValue={state.values?.phone ?? ''}
        className={input}
        required
      />
      <input
        name="name"
        placeholder="Name (optional)"
        defaultValue={state.values?.name ?? ''}
        className={input}
      />
      <input name="text" placeholder="Message (for “writes”)" className={input} />
      <select name="kind" defaultValue={state.values?.kind || 'join'} className={input}>
        <option value="join">joins</option>
        <option value="request">asks to join</option>
        <option value="message">writes</option>
        <option value="leave">leaves</option>
      </select>
      <button type="submit" disabled={pending} className={`${primary} mt-1`}>
        Simulate
      </button>
      <div className="sm:col-span-5">
        <Notice state={state} />
      </div>
    </form>
  );
}
