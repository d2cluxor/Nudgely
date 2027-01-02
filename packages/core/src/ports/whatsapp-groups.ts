import type { JoinApprovalMode } from '../wa-groups';
import type { AdapterContext } from './common';

/**
 * WhatsApp Cloud API Groups (H3). Endpoints from Meta's Group Management reference
 * (developers.facebook.com/documentation/business-messaging/whatsapp/groups/reference),
 * checked 31 Dec 2026:
 *   POST   /<PHONE_NUMBER_ID>/groups          create (result arrives in group_lifecycle_update)
 *   GET    /<PHONE_NUMBER_ID>/groups          active groups
 *   GET    /<GROUP_ID>?fields=...             group info
 *   POST   /<GROUP_ID>                        subject, description, picture
 *   DELETE /<GROUP_ID>                        delete (removes everyone)
 *   GET    /<GROUP_ID>/invite_link            invite link
 *   POST   /<GROUP_ID>/invite_link            reset invite link (old links stop working)
 *   DELETE /<GROUP_ID>/participants           remove up to 8
 *   GET/POST/DELETE /<GROUP_ID>/join_requests list, approve, reject
 *   POST   /<PHONE_NUMBER_ID>/messages        recipient_type "group", to = group id
 */
export interface GroupCreateResult {
  /**
   * Meta's request id; the group_lifecycle_update webhook echoes it (checked 2 Jan 2027). Whether
   * the create call itself returns it [VERIFY] — not in public docs as of 2 Jan 2027.
   */
  requestId: string | null;
  /** Filled at once by adapters that know it (the sandbox, or Meta if it answers with it). */
  groupId?: string | null;
  inviteLink?: string | null;
}

export interface GroupInfo {
  id: string;
  subject: string | null;
  description: string | null;
  suspended: boolean;
  joinApprovalMode: JoinApprovalMode | null;
  totalParticipants: number | null;
  participants: Array<{ phone: string | null; userId: string | null; username: string | null }>;
}

export interface GroupJoinRequest {
  joinRequestId: string;
  phone: string | null;
  userId: string | null;
  username: string | null;
  createdAt: Date | null;
}

export type GroupMessageBody =
  | { type: 'text'; text: string; previewUrl?: boolean }
  | {
      type: 'image' | 'video' | 'document' | 'audio';
      mediaId: string;
      caption?: string | null;
      filename?: string | null;
    }
  | { type: 'template'; templateName: string; language: string; components: unknown[] };

export interface WhatsAppGroupsProvider {
  readonly id: string;
  createGroup(
    ctx: AdapterContext,
    g: { subject: string; description: string; joinApprovalMode: JoinApprovalMode },
  ): Promise<GroupCreateResult>;
  getGroup(ctx: AdapterContext, groupId: string): Promise<GroupInfo>;
  updateGroup(
    ctx: AdapterContext,
    groupId: string,
    s: {
      subject?: string;
      description?: string;
      picture?: { bytes: Uint8Array; mime: 'image/jpeg' };
    },
  ): Promise<{ requestId: string | null }>;
  deleteGroup(ctx: AdapterContext, groupId: string): Promise<void>;
  getInviteLink(ctx: AdapterContext, groupId: string): Promise<string>;
  resetInviteLink(ctx: AdapterContext, groupId: string): Promise<string>;
  /** `users` are phone numbers (E.164) or BSUIDs; at most 8. */
  removeParticipants(
    ctx: AdapterContext,
    groupId: string,
    users: Array<{ phone?: string | null; userId?: string | null }>,
  ): Promise<{ requestId: string | null }>;
  listJoinRequests(ctx: AdapterContext, groupId: string): Promise<GroupJoinRequest[]>;
  decideJoinRequests(
    ctx: AdapterContext,
    groupId: string,
    decision: 'approve' | 'reject',
    joinRequestIds: string[],
  ): Promise<{ done: string[]; failed: string[] }>;
  sendGroupMessage(
    ctx: AdapterContext,
    msg: { groupId: string; body: GroupMessageBody; clientReference: string },
  ): Promise<{ providerMessageId: string }>;
  /** Upload a file for a post (same /media endpoint as 1:1 messages). */
  uploadMedia(
    ctx: AdapterContext,
    file: { bytes: Uint8Array; mime: string },
  ): Promise<{ mediaId: string }>;
}
