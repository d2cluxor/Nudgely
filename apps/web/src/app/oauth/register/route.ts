import { handleRegister } from '@/lib/oauth/handlers';
import { oauthDeps } from '@/lib/oauth';

/** RFC 7591 dynamic client registration (kept for clients without CIMD support). */
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const handle = (req: Request) => handleRegister(req, oauthDeps);
export const POST = handle;
export const OPTIONS = handle;
