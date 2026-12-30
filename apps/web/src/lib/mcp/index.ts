import 'server-only';
import { clientIp } from '@/lib/client-ip';
import { appPool } from '@/lib/db';
import { apiKeyPepper } from '@/lib/keys';
import { oauthBase } from '@/lib/oauth';
import { createMcpBackend, createMcpDeps } from './backend';

/** The real data behind the MCP tools: API v1 and MCP functions in @nudgely/db. */
export const mcpBackend = createMcpBackend(appPool);

/** /mcp with API keys or OAuth access tokens, the app's pool and APP_BASE_URL. */
export const mcpDeps = createMcpDeps({ pool: appPool, apiKeyPepper, baseUrl: oauthBase, clientIp });
