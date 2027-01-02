import { randomUUID } from 'node:crypto';
import {
  cleanBsuid,
  GROUP_MAX_PARTICIPANTS,
  GROUP_REMOVE_BATCH_MAX,
  isInviteLink,
  metaErrorKind,
  metaGraphVersion,
  metaPhoneToE164,
  type JoinApprovalMode,
} from '@nudgely/core';
import {
  ProviderError,
  type AdapterContext,
  type GroupCreateResult,
  type GroupInfo,
  type GroupJoinRequest,
  type GroupMessageBody,
  type WhatsAppGroupsProvider,
} from '@nudgely/core/ports';

/**
 * WhatsApp Cloud API Groups adapter (H3). Same token and Graph version as the WhatsApp adapter
 * (META_GRAPH_VERSION). Endpoints follow Meta's Group Management and Group Messaging references
 * (checked 31 Dec 2026). The send response for group messages is the Messages API one
 * (messages[0].id; the pin sample shows it, checked 2 Jan 2027). Still not settled by Meta's
 * docs and marked [VERIFY] — not in public docs as of 2 Jan 2027, a live group call settles them:
 *  - the synchronous body of POST /<phone>/groups (we read request_id, else id);
 *  - the multipart field for the group picture: the JSON sample says `profile_picture_file`
 *    (what we send) but the curl sample on the same page uses `file`.
 */
export interface MetaGroupsOptions {
  graphVersion?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;
const GROUP_ID = /^[A-Za-z0-9@._:-]{3,128}$/;
const str = (v: unknown): string | null =>
  typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : null;

export class MetaWhatsAppGroupsProvider implements WhatsAppGroupsProvider {
  readonly id = 'meta_cloud';
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeout: number;

  constructor(opts: MetaGroupsOptions = {}) {
    this.#base = `${(opts.baseUrl ?? 'https://graph.facebook.com').replace(/\/+$/, '')}/${metaGraphVersion(opts.graphVersion)}`;
    this.#fetch = opts.fetch ?? fetch;
    this.#timeout = opts.timeoutMs ?? 15_000;
  }

  async #send(
    ctx: AdapterContext,
    method: string,
    path: string,
    body?: Json | FormData,
  ): Promise<Json> {
    return ctx.credentials.use(async (secret) => {
      const signal = ctx.signal
        ? AbortSignal.any([ctx.signal, AbortSignal.timeout(this.#timeout)])
        : AbortSignal.timeout(this.#timeout);
      const form = body instanceof FormData;
      let res: Response;
      try {
        res = await this.#fetch(`${this.#base}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${secret.toString('utf8')}`,
            ...(body && !form ? { 'content-type': 'application/json' } : {}),
          },
          body: body ? (form ? body : JSON.stringify(body)) : undefined,
          signal,
        });
      } catch {
        throw new ProviderError('provider_unavailable', true, 'network');
      }
      const data = ((await res.json().catch(() => ({}))) ?? {}) as Json;
      if (!res.ok || data.error) {
        const err = (data.error ?? {}) as { code?: number };
        const { kind, retryable } = metaErrorKind(err.code, res.status);
        const retryAfter = Number(res.headers.get('retry-after'));
        throw new ProviderError(
          kind,
          retryable,
          err.code !== undefined ? String(err.code) : `http_${res.status}`,
          Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined,
        );
      }
      return data;
    });
  }

  #phone(ctx: AdapterContext): string {
    const id = ctx.account?.phoneNumberId;
    if (!id) throw new ProviderError('bad_request', false, 'missing_phone_number_id');
    return encodeURIComponent(id);
  }
  #group(id: string): string {
    if (!GROUP_ID.test(id)) throw new ProviderError('bad_request', false, 'group_id');
    return encodeURIComponent(id);
  }

  async createGroup(
    ctx: AdapterContext,
    g: { subject: string; description: string; joinApprovalMode: JoinApprovalMode },
  ): Promise<GroupCreateResult> {
    const r = await this.#send(ctx, 'POST', `/${this.#phone(ctx)}/groups`, {
      messaging_product: 'whatsapp',
      subject: g.subject,
      ...(g.description ? { description: g.description } : {}),
      join_approval_mode: g.joinApprovalMode,
    });
    const link = str(r.invite_link);
    return {
      requestId: str(r.request_id) ?? null,
      groupId: str(r.group_id),
      inviteLink: link && isInviteLink(link) ? link : null,
    };
  }

  async getGroup(ctx: AdapterContext, groupId: string): Promise<GroupInfo> {
    const r = await this.#send(
      ctx,
      'GET',
      `/${this.#group(groupId)}?fields=subject,description,participants,join_approval_mode,suspended,total_participant_count`,
    );
    const mode = str(r.join_approval_mode);
    const total = Number(r.total_participant_count);
    return {
      id: str(r.id) ?? groupId,
      subject: str(r.subject),
      description: str(r.description),
      suspended: r.suspended === true || r.suspended === 'true',
      joinApprovalMode: mode === 'auto_approve' || mode === 'approval_required' ? mode : null,
      totalParticipants: Number.isFinite(total) ? total : null,
      participants: (Array.isArray(r.participants) ? r.participants : [])
        .slice(0, GROUP_MAX_PARTICIPANTS * 4)
        .map((p) => p as Json)
        .map((p) => ({
          phone: metaPhoneToE164(str(p.wa_id) ?? undefined),
          userId: cleanBsuid(str(p.user_id) ?? undefined) ?? null,
          username: str(p.username),
        })),
    };
  }

  async updateGroup(
    ctx: AdapterContext,
    groupId: string,
    s: {
      subject?: string;
      description?: string;
      picture?: { bytes: Uint8Array; mime: 'image/jpeg' };
    },
  ): Promise<{ requestId: string | null }> {
    let body: Json | FormData;
    if (s.picture) {
      const form = new FormData();
      form.set('messaging_product', 'whatsapp');
      if (s.subject !== undefined) form.set('subject', s.subject);
      if (s.description !== undefined) form.set('description', s.description);
      form.set(
        'profile_picture_file',
        new Blob([new Uint8Array(s.picture.bytes)], { type: 'image/jpeg' }),
        'group.jpg',
      );
      body = form;
    } else {
      body = {
        messaging_product: 'whatsapp',
        ...(s.subject !== undefined ? { subject: s.subject } : {}),
        ...(s.description !== undefined ? { description: s.description } : {}),
      };
    }
    const r = await this.#send(ctx, 'POST', `/${this.#group(groupId)}`, body);
    return { requestId: str(r.request_id) };
  }

  async deleteGroup(ctx: AdapterContext, groupId: string): Promise<void> {
    await this.#send(ctx, 'DELETE', `/${this.#group(groupId)}`);
  }

  async getInviteLink(ctx: AdapterContext, groupId: string): Promise<string> {
    return inviteLinkOf(await this.#send(ctx, 'GET', `/${this.#group(groupId)}/invite_link`));
  }

  async resetInviteLink(ctx: AdapterContext, groupId: string): Promise<string> {
    return inviteLinkOf(
      await this.#send(ctx, 'POST', `/${this.#group(groupId)}/invite_link`, {
        messaging_product: 'whatsapp',
      }),
    );
  }

  async removeParticipants(
    ctx: AdapterContext,
    groupId: string,
    users: Array<{ phone?: string | null; userId?: string | null }>,
  ): Promise<{ requestId: string | null }> {
    const participants = users
      .map((u) =>
        u.userId ? { user_id: u.userId } : u.phone ? { user: u.phone.replace(/^\+/, '') } : null,
      )
      .filter((x) => x !== null);
    if (!participants.length) throw new ProviderError('bad_request', false, 'no_participants');
    if (participants.length > GROUP_REMOVE_BATCH_MAX)
      throw new ProviderError('bad_request', false, 'too_many_participants');
    const r = await this.#send(ctx, 'DELETE', `/${this.#group(groupId)}/participants`, {
      messaging_product: 'whatsapp',
      participants,
    });
    return { requestId: str(r.request_id) };
  }

  async listJoinRequests(ctx: AdapterContext, groupId: string): Promise<GroupJoinRequest[]> {
    const r = await this.#send(ctx, 'GET', `/${this.#group(groupId)}/join_requests`);
    return (Array.isArray(r.data) ? r.data : [])
      .map((x) => x as Json)
      .map((x) => ({
        joinRequestId: str(x.join_request_id) ?? '',
        phone: metaPhoneToE164(str(x.wa_id) ?? undefined),
        userId: cleanBsuid(str(x.user_id) ?? undefined) ?? null,
        username: str(x.username),
        createdAt:
          Number(x.creation_timestamp) > 0 ? new Date(Number(x.creation_timestamp) * 1000) : null,
      }))
      .filter((x) => x.joinRequestId);
  }

  async decideJoinRequests(
    ctx: AdapterContext,
    groupId: string,
    decision: 'approve' | 'reject',
    joinRequestIds: string[],
  ): Promise<{ done: string[]; failed: string[] }> {
    const ids = joinRequestIds.filter((x) => /^[A-Za-z0-9._:-]{1,200}$/.test(x));
    if (!ids.length) return { done: [], failed: [] };
    const r = await this.#send(
      ctx,
      decision === 'approve' ? 'POST' : 'DELETE',
      `/${this.#group(groupId)}/join_requests`,
      {
        messaging_product: 'whatsapp',
        join_requests: ids,
      },
    );
    const doneRaw = decision === 'approve' ? r.approved_join_requests : r.rejected_join_requests;
    const done = (Array.isArray(doneRaw) ? doneRaw : []).map(str).filter((x): x is string => !!x);
    const failed = (Array.isArray(r.failed_join_requests) ? r.failed_join_requests : [])
      .map((x) => str((x as Json).join_request_id))
      .filter((x): x is string => !!x);
    return { done, failed };
  }

  async sendGroupMessage(
    ctx: AdapterContext,
    msg: { groupId: string; body: GroupMessageBody; clientReference: string },
  ): Promise<{ providerMessageId: string }> {
    this.#group(msg.groupId);
    const b = msg.body;
    const content: Json =
      b.type === 'text'
        ? { text: { preview_url: b.previewUrl ?? true, body: b.text } }
        : b.type === 'template'
          ? {
              template: {
                name: b.templateName,
                language: { code: b.language },
                components: b.components,
              },
            }
          : {
              [b.type]: {
                id: b.mediaId,
                ...(b.caption && b.type !== 'audio' ? { caption: b.caption } : {}),
                ...(b.type === 'document' && b.filename ? { filename: b.filename } : {}),
              },
            };
    const r = await this.#send(ctx, 'POST', `/${this.#phone(ctx)}/messages`, {
      messaging_product: 'whatsapp',
      recipient_type: 'group',
      to: msg.groupId,
      type: b.type,
      ...content,
      biz_opaque_callback_data: msg.clientReference,
    });
    const id = str(((r.messages as Json[] | undefined) ?? [])[0]?.id);
    if (!id) throw new ProviderError('unknown', true, 'no_message_id');
    return { providerMessageId: id };
  }

  async uploadMedia(
    ctx: AdapterContext,
    file: { bytes: Uint8Array; mime: string },
  ): Promise<{ mediaId: string }> {
    const form = new FormData();
    form.set('messaging_product', 'whatsapp');
    form.set('type', file.mime);
    form.set('file', new Blob([new Uint8Array(file.bytes)], { type: file.mime }), 'upload');
    const r = await this.#send(ctx, 'POST', `/${this.#phone(ctx)}/media`, form);
    const id = str(r.id);
    if (!id) throw new ProviderError('unknown', true, 'no_media_id');
    return { mediaId: id };
  }
}

function inviteLinkOf(r: Json): string {
  const link = str(r.invite_link);
  if (!link || !isInviteLink(link)) throw new ProviderError('unknown', true, 'no_invite_link');
  return link;
}

/**
 * Simulated groups for local runs and tests: nothing leaves the process. Creating a group answers
 * at once with a group id and invite link (Meta sends those in a webhook instead); joins, leaves
 * and member messages are simulated from the app through the same apply path as webhooks.
 *
 * Deterministic behaviour:
 *  - a subject containing "fail" is refused as not eligible (no blue tick);
 *  - every call is recorded in `calls` for tests.
 */
export class SandboxWhatsAppGroupsProvider implements WhatsAppGroupsProvider {
  readonly id = 'sandbox';
  readonly calls: Array<{ op: string; args: unknown }> = [];
  readonly #groups = new Map<
    string,
    { subject: string; description: string; mode: JoinApprovalMode; link: string }
  >();

  #record(op: string, args: unknown) {
    this.calls.push({ op, args });
    if (this.calls.length > 500) this.calls.shift();
  }
  static link(): string {
    return `https://chat.whatsapp.com/Sbx${randomUUID().replace(/-/g, '').slice(0, 19)}`;
  }

  async createGroup(
    _ctx: AdapterContext,
    g: { subject: string; description: string; joinApprovalMode: JoinApprovalMode },
  ): Promise<GroupCreateResult> {
    this.#record('createGroup', g);
    if (/fail/i.test(g.subject)) throw new ProviderError('bad_request', false, 'not_eligible');
    const groupId = `sbxgrp${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const link = SandboxWhatsAppGroupsProvider.link();
    this.#groups.set(groupId, {
      subject: g.subject,
      description: g.description,
      mode: g.joinApprovalMode,
      link,
    });
    return { requestId: `sbxreq${randomUUID().slice(0, 8)}`, groupId, inviteLink: link };
  }
  async getGroup(_ctx: AdapterContext, groupId: string): Promise<GroupInfo> {
    this.#record('getGroup', { groupId });
    const g = this.#groups.get(groupId);
    return {
      id: groupId,
      subject: g?.subject ?? null,
      description: g?.description ?? null,
      suspended: false,
      joinApprovalMode: g?.mode ?? null,
      totalParticipants: null,
      participants: [],
    };
  }
  async updateGroup(
    _ctx: AdapterContext,
    groupId: string,
    s: { subject?: string; description?: string; picture?: { bytes: Uint8Array } },
  ) {
    this.#record('updateGroup', {
      groupId,
      subject: s.subject,
      description: s.description,
      picture: s.picture ? s.picture.bytes.length : null,
    });
    return { requestId: `sbxreq${randomUUID().slice(0, 8)}` };
  }
  async deleteGroup(_ctx: AdapterContext, groupId: string) {
    this.#record('deleteGroup', { groupId });
    this.#groups.delete(groupId);
  }
  async getInviteLink(_ctx: AdapterContext, groupId: string) {
    this.#record('getInviteLink', { groupId });
    return this.#groups.get(groupId)?.link ?? SandboxWhatsAppGroupsProvider.link();
  }
  async resetInviteLink(_ctx: AdapterContext, groupId: string) {
    this.#record('resetInviteLink', { groupId });
    const link = SandboxWhatsAppGroupsProvider.link();
    const g = this.#groups.get(groupId);
    if (g) g.link = link;
    return link;
  }
  async removeParticipants(
    _ctx: AdapterContext,
    groupId: string,
    users: Array<{ phone?: string | null; userId?: string | null }>,
  ) {
    this.#record('removeParticipants', { groupId, users });
    if (!users.length || users.length > GROUP_REMOVE_BATCH_MAX)
      throw new ProviderError('bad_request', false, 'participants');
    return { requestId: `sbxreq${randomUUID().slice(0, 8)}` };
  }
  async listJoinRequests(_ctx: AdapterContext, groupId: string): Promise<GroupJoinRequest[]> {
    this.#record('listJoinRequests', { groupId });
    return [];
  }
  async decideJoinRequests(
    _ctx: AdapterContext,
    groupId: string,
    decision: 'approve' | 'reject',
    ids: string[],
  ) {
    this.#record('decideJoinRequests', { groupId, decision, ids });
    return { done: ids, failed: [] };
  }
  async sendGroupMessage(
    _ctx: AdapterContext,
    msg: { groupId: string; body: GroupMessageBody; clientReference: string },
  ) {
    this.#record('sendGroupMessage', msg);
    if (msg.body.type === 'text' && /simulate-fail/.test(msg.body.text))
      throw new ProviderError('bad_request', false, 'sandbox_fail');
    return { providerMessageId: `wamid.sbxg.${randomUUID()}` };
  }
  async uploadMedia(_ctx: AdapterContext, file: { bytes: Uint8Array; mime: string }) {
    this.#record('uploadMedia', { size: file.bytes.length, mime: file.mime });
    return { mediaId: `sbxmedia${randomUUID().slice(0, 8)}` };
  }
}
