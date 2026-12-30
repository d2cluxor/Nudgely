import { handlePopupScript } from '@/lib/popups';
import { popupDeps } from './deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The brand's site loads <script src=".../popups/<token>.js" async>. Always valid JS. */
export async function GET(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return handlePopupScript(token, popupDeps(request));
}
