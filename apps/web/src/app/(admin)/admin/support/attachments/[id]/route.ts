import { SupportError } from '@nudgely/core';
import { staffTicketAttachment } from '@nudgely/db';
import { screenshotResponse } from '@/lib/attachment-response';
import { appPool } from '@/lib/db';
import { requireStaff } from '@/lib/staff';

/** A ticket screenshot for support, owner and developer staff (Postgres checks and logs the view). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user } = await requireStaff(['owner', 'developer', 'support']);
  try {
    const file = await staffTicketAttachment(appPool(), user.id, id);
    return file ? screenshotResponse(file) : new Response('Not found', { status: 404 });
  } catch (err) {
    if (err instanceof SupportError) return new Response('Not found', { status: 404 });
    throw err;
  }
}
