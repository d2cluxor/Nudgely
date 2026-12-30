import { handlePopupView } from '@/lib/popups';
import { popupDeps } from '../deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handle(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return handlePopupView(request, token, popupDeps(request));
}

export { handle as POST, handle as OPTIONS };
