import { can } from '@nudgely/core';
import { incomingCalls, membershipBySlug } from '@nudgely/db';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';
import type { IncomingCallJson } from '@/lib/webrtc';

export const dynamic = 'force-dynamic';

/** The call bar polls this every 2 s: customer calls still ringing that nobody has taken. */
export async function GET(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const session = await getSession();
  if (!session) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership) return Response.json({ error: 'not_found' }, { status: 404 });
  const headers = { 'cache-control': 'no-store' };
  if (!can(membership.role, 'inbox.reply')) return Response.json({ calls: [] }, { headers });
  const rows = await incomingCalls(appPool(), {
    workspaceId: membership.workspaceId,
    userId: session.user.id,
    role: membership.role,
  });
  const calls: IncomingCallJson[] = rows.map((c) => ({
    id: c.id,
    contactId: c.contactId,
    contactName: c.contactName,
    phone: c.phone,
    ringingAt: new Date(c.ringingAt).toISOString(),
    offerSdp: c.offerSdp,
  }));
  return Response.json({ calls }, { headers });
}
