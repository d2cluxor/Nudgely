import { preflight, serverMetadataResponse } from '@/lib/oauth/handlers';
import { oauthBase } from '@/lib/oauth';

/** RFC 8414 authorization server metadata for MCP connectors (claude.ai, ChatGPT). */
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const GET = () => serverMetadataResponse(oauthBase());
export const OPTIONS = () => preflight('GET, OPTIONS');
