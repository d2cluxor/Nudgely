import { preflight, resourceMetadataResponse } from '@/lib/oauth/handlers';
import { oauthBase } from '@/lib/oauth';

/** RFC 9728 protected resource metadata (root form; the same document as …/mcp). */
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const GET = () => resourceMetadataResponse(oauthBase());
export const OPTIONS = () => preflight('GET, OPTIONS');
