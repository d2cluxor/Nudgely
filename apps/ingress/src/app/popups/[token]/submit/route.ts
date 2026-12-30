import { handlePopupSubmit } from '@/lib/popups';
import { popupDeps, requestMeta } from '../deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handle(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return handlePopupSubmit(request, token, popupDeps(request), requestMeta(request));
}

export { handle as POST, handle as OPTIONS };
