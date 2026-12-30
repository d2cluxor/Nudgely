import { preflight, resourceMetadataResponse } from '@/lib/oauth/handlers';
import { oauthBase } from '@/lib/oauth';

/** RFC 9728 protected resource metadata for /mcp (the URL in WWW-Authenticate resource_metadata). */
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const GET = () => resourceMetadataResponse(oauthBase());
export const OPTIONS = () => preflight('GET, OPTIONS');
