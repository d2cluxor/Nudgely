import { handleMcp } from '@/lib/mcp/handler';
import { mcpDeps } from '@/lib/mcp';

/** The Nudgely MCP server (A3): Streamable HTTP, API key auth. See /developers#mcp. */
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const handle = async (req: Request) => {
  try {
    return await handleMcp(req, mcpDeps);
  } catch (err) {
    console.error('mcp error', err);
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Something went wrong on our side. Try again.' },
        id: null,
      }),
      { status: 500, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } },
    );
  }
};

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
export const OPTIONS = handle;
