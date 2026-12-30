import { handleToken } from '@/lib/oauth/handlers';
import { oauthDeps } from '@/lib/oauth';

/** OAuth 2.1 token endpoint: authorization_code with PKCE S256, refresh_token with rotation. */
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const handle = (req: Request) => handleToken(req, oauthDeps);
export const POST = handle;
export const OPTIONS = handle;
