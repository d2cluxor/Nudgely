import { can } from '@nudgely/core';
import { hangUpCall, membershipBySlug } from '@nudgely/db';
import { whatsAppProviderFor } from '@nudgely/adapters';
import { credentialVault } from '@/lib/keys';
import { appPool } from '@/lib/db';
import { getSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

const isId = (v: string | null): v is string => !!v && /^[0-9a-f-]{36}$/i.test(v);

/**
 * Ends a call while the tab is closing (`fetch(..., { keepalive: true })` from the call bar; a
 * server action would be dropped by the browser). The custom header keeps other sites out: a
 * cross-site request with it needs a CORS preflight, which this route never grants.
 */
export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  if (req.headers.get('x-nudgely-call') !== 'hangup') return new Response(null, { status: 400 });
  const { slug } = await params;
  const id = new URL(req.url).searchParams.get('id');
  if (!isId(id)) return new Response(null, { status: 400 });
  const session = await getSession();
  if (!session) return new Response(null, { status: 401 });
  const membership = await membershipBySlug(appPool(), session.user.id, slug);
  if (!membership || !can(membership.role, 'inbox.reply'))
    return new Response(null, { status: 404 });
  try {
    await hangUpCall(
      appPool(),
      credentialVault(),
      { workspaceId: membership.workspaceId, userId: session.user.id, role: membership.role },
      id,
      whatsAppProviderFor,
    );
  } catch {
    /* already over, or not this workspace's call */
  }
  return new Response(null, { status: 204 });
}
