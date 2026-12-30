import { handleRevoke } from '@/lib/oauth/handlers';
import { oauthDeps } from '@/lib/oauth';

/** RFC 7009 token revocation. */
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const handle = (req: Request) => handleRevoke(req, oauthDeps);
export const POST = handle;
export const OPTIONS = handle;
