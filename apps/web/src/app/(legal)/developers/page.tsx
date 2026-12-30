import type { Metadata } from 'next';
import Link from 'next/link';
import { API_ENDPOINTS, MCP_RATE_LIMIT, MCP_TOOLS, SCOPE_GROUPS } from '@nudgely/core';
import { oauthEndpoints } from '@/lib/oauth';

export const metadata: Metadata = { title: 'Developers: REST API' };
export const dynamic = 'force-dynamic';

const METHOD_STYLE: Record<string, string> = {
  GET: 'bg-info-bg text-info',
  POST: 'bg-success-bg text-success',
  PATCH: 'bg-warning-bg text-warning',
};

function Code({ children }: { children: string }) {
  return (
    <pre className="overflow-x-auto rounded-md bg-fg p-3 font-mono text-xs leading-relaxed text-bg">
      {children}
    </pre>
  );
}

export default function DevelopersPage() {
  const base = `${(process.env.BETTER_AUTH_URL ?? 'http://localhost:3000').replace(/\/$/, '')}/v1`;
  const tags = [...new Set(API_ENDPOINTS.map((e) => e.tag))];
  const oauth = oauthEndpoints();
  // The exact address to paste into Claude or ChatGPT (also the OAuth resource).
  const mcpUrl = oauth.resource;
  return (
    <>
      <h1>Nudgely REST API</h1>
      <p>
        Connect your own systems (an ERP, a loyalty app, your website’s backend) to your contacts,
        consent records, WhatsApp messages and events. Everything is JSON over HTTPS at{' '}
        <code>{base}</code>. The full description is at{' '}
        <a href="/v1/openapi.json" className="text-primary hover:underline">
          /v1/openapi.json
        </a>{' '}
        (OpenAPI 3.1): import it into Postman or a code generator.
      </p>

      <h2 id="auth">Keys</h2>
      <p>
        An owner or admin creates keys in <strong>Settings → Developer</strong> and picks what each
        key may do. The key is shown once; we keep only a hash. Send it as a bearer token:
      </p>
      <Code>{`curl ${base}/workspace \\\n  -H "Authorization: Bearer pk_live_…"`}</Code>
      <p>
        <strong>Live keys</strong> (<code>pk_live_</code>) work on real data.{' '}
        <strong>Test keys</strong> (<code>pk_test_</code>) run every check and return the same
        answers with <code>&quot;livemode&quot;: false</code>, but store nothing and send nothing:
        use them while you build.
      </p>

      <h2 id="scopes">Permissions</h2>
      <ul>
        {SCOPE_GROUPS.map((g) => (
          <li key={g.label}>
            <strong>{g.label}</strong> (
            {g.scopes.map((s) => (
              <code key={s} className="mr-1">
                {s}
              </code>
            ))}
            ): {g.help}
          </li>
        ))}
      </ul>

      <h2 id="limits">Rate limits</h2>
      <p>
        Each brand gets a number of requests per minute that depends on the plan (60 on the free
        plan). Every answer says where you stand in <code>RateLimit-Limit</code>,{' '}
        <code>RateLimit-Remaining</code> and <code>RateLimit-Reset</code> (seconds). Over the limit
        you get <code>429</code> with <code>Retry-After</code>.
      </p>

      <h2 id="idempotency">Safe retries</h2>
      <p>
        Send an <code>Idempotency-Key</code> header (a fresh UUID per request) with POST and PATCH.
        If the network drops and you retry with the same key within 24 hours, you get the first
        answer back (marked <code>Idempotent-Replayed: true</code>) and nothing happens twice. It is
        required for sending messages and events. Reusing a key with a different body is refused
        with <code>422</code>.
      </p>

      <h2 id="errors">Errors</h2>
      <p>
        Every error has the same shape. Quote the request id when you write to support; it is also
        in the <code>X-Request-Id</code> header.
      </p>
      <Code>{`{\n  "error": {\n    "type": "invalid_request",\n    "code": "invalid_phone",\n    "message": "phone is not a valid mobile number (use E.164, e.g. +919812345678).",\n    "param": "phone",\n    "request_id": "req_8Xc2…"\n  }\n}`}</Code>
      <p>
        <code>400</code> bad input · <code>401</code> missing or wrong key · <code>403</code> the
        key lacks the permission · <code>404</code> not found · <code>409</code> the same key is
        still running · <code>422</code> understood but not allowed (e.g. no consent with{' '}
        <code>on_block: error</code>) · <code>429</code> slow down · <code>500</code> our fault,
        safe to retry.
      </p>

      <h2 id="pagination">Lists</h2>
      <p>
        Lists come newest first, 50 at a time (up to 200 with <code>limit</code>). When{' '}
        <code>has_more</code> is true, pass <code>next_cursor</code> as <code>cursor</code> to get
        the next page.
      </p>

      <h2 id="consent">Consent comes first</h2>
      <p>
        Creating a contact never opts them in. Record how they agreed with{' '}
        <code>POST /contacts/&#123;id&#125;/consents</code> (the consent text version and your
        proof), as India’s DPDP Act expects. <code>POST /messages</code> checks consent, the
        suppression list, frequency caps and quiet hours exactly like campaigns do, and returns{' '}
        <code>skipped</code> with the reason instead of sending.
      </p>

      <h2 id="mcp">AI assistants (MCP)</h2>
      <p>
        Nudgely is also a remote MCP server, so Claude, ChatGPT and other AI assistants can look up
        contacts, segments, templates, results and recent chats, and prepare campaigns for you. The
        address is <code>{mcpUrl}</code> (Streamable HTTP). There are two ways to connect:
      </p>
      <ul>
        <li>
          <strong>Sign in (OAuth)</strong>, for claude.ai and ChatGPT: add the address as a
          connector, sign in to Nudgely when asked, pick the workspace and press{' '}
          <strong>Allow</strong>. No key to copy. Members can give the assistant only what their own
          role allows; owners and admins can give everything below.
        </li>
        <li>
          <strong>An API key</strong>, for your own code and tools that take a header: make a key in{' '}
          <strong>Settings → Developer</strong> with only the permissions the assistant needs, and
          send it as <code>Authorization: Bearer pk_live_…</code>.
        </li>
      </ul>
      <p>
        <strong>An assistant never sends anything.</strong> <code>draft_campaign</code> makes a
        draft, and <code>submit_campaign_for_approval</code> puts it in the approval queue. A
        campaign made through MCP always waits for an owner or admin to approve it in Nudgely, even
        if your brand has approvals switched off. Every change is in the activity log with the app’s
        or key’s name and “via MCP”. Each connection or key may make {MCP_RATE_LIMIT.limit} MCP
        calls a minute, on top of the workspace’s API limit. Without the <code>contacts:read</code>{' '}
        permission, names and numbers in inbox results are masked and message text is hidden.
      </p>
      <ul>
        {MCP_TOOLS.map((t) => (
          <li key={t.name}>
            <code>{t.name}</code> ({t.scopes.join(', ')}): {t.description}
          </li>
        ))}
      </ul>
      <h3 className="pt-2 text-h3 font-semibold">Claude (claude.ai, Desktop and mobile)</h3>
      <ol>
        <li>
          Free, Pro, Max: open <strong>Customize → Connectors</strong>, select <strong>Add</strong>{' '}
          → <strong>Add custom connector</strong>. Team and Enterprise: an Owner adds it once in{' '}
          <strong>Organization settings → Connectors</strong>, and each member then finds it in
          their own connectors.
        </li>
        <li>
          Name it Nudgely and paste <code>{mcpUrl}</code>. Keep the sign-in options Claude marks as{' '}
          <em>Detected</em> (OAuth, with Claude’s own client); you don’t need a client ID or secret.
        </li>
        <li>
          Select <strong>Connect</strong>, sign in to Nudgely, pick the workspace and select{' '}
          <strong>Allow</strong>.
        </li>
      </ol>
      <p>
        Claude Code signs in the same way:{' '}
        <code>{`claude mcp add --transport http nudgely ${mcpUrl}`}</code>, then run{' '}
        <code>/mcp</code> in Claude Code to sign in. To use a key instead (for scripts and CI):
      </p>
      <Code>{`claude mcp add --transport http nudgely ${mcpUrl} \\\n  --header "Authorization: Bearer $NUDGELY_KEY"`}</Code>
      <h3 className="pt-2 text-h3 font-semibold">ChatGPT</h3>
      <ol>
        <li>
          Open <strong>Plugins</strong> in ChatGPT, select <strong>+</strong> →{' '}
          <strong>Add custom MCP server</strong>. In a ChatGPT Business or Enterprise workspace, an
          admin may first need to allow custom MCP servers (developer mode).
        </li>
        <li>
          Name it Nudgely, choose <strong>Public endpoint</strong> and paste <code>{mcpUrl}</code>.
          For authentication choose <strong>OAuth</strong>; ChatGPT finds everything else by itself.
        </li>
        <li>
          Confirm the warning, create it, then sign in to Nudgely, pick the workspace and select{' '}
          <strong>Allow</strong>.
        </li>
      </ol>
      <p>
        The OpenAI Responses API and Agents SDK can use a key instead: give the address as{' '}
        <code>server_url</code> and the key in the <code>authorization</code> field.
      </p>
      <h3 className="pt-2 text-h3 font-semibold">Disconnecting</h3>
      <p>
        Every app connected by sign-in is listed in{' '}
        <strong>Settings → Developer → Connected apps</strong>, with who connected it, what it may
        do and when it was last used. <strong>Disconnect</strong> stops it at once; owners, admins
        and developers can disconnect anyone’s, other members their own. Removing a member also ends
        the apps they connected.
      </p>
      <h3 className="pt-2 text-h3 font-semibold">For developers of other MCP clients</h3>
      <p>
        Nudgely follows the MCP authorization spec: OAuth 2.1 with PKCE (S256 only), protected
        resource metadata at <code>{oauth.resourceMetadata}</code> (also pointed to by{' '}
        <code>WWW-Authenticate</code> on a 401), server metadata at{' '}
        <code>{oauth.serverMetadata}</code>, Client ID Metadata Documents (preferred) and Dynamic
        Client Registration, and the <code>resource</code> parameter (tokens only work for{' '}
        <code>{mcpUrl}</code>). Redirect URIs must be https, or http on localhost / 127.0.0.1 (any
        port) for apps on a computer. Access tokens last an hour; refresh tokens 30 days and change
        on every use. A tool call beyond what was allowed gets 403 with{' '}
        <code>error=&quot;insufficient_scope&quot;</code> and the scope it needs.
      </p>
      <p>
        Test it with the MCP Inspector: <code>npx @modelcontextprotocol/inspector</code>, choose
        Streamable HTTP and paste the address; use its OAuth flow, or add an Authorization header
        with a <code>pk_test_</code> key (it stores nothing).
      </p>

      <h2 id="endpoints">Endpoints</h2>
      {tags.map((tag) => (
        <section key={tag} className="space-y-3">
          <h3 className="pt-2 text-h3 font-semibold">{tag}</h3>
          {API_ENDPOINTS.filter((e) => e.tag === tag).map((e) => (
            <article
              key={`${e.method} ${e.path}`}
              id={`${e.method}-${e.path}`.toLowerCase().replace(/[^a-z0-9]+/g, '-')}
              className="space-y-2 rounded-lg border border-border bg-bg p-4"
              data-testid="api-endpoint"
            >
              <p className="flex flex-wrap items-center gap-2">
                <span
                  className={`rounded px-1.5 py-0.5 font-mono text-xs font-semibold ${METHOD_STYLE[e.method] ?? ''}`}
                >
                  {e.method}
                </span>
                <code className="font-mono text-sm">/v1{e.path}</code>
                <span className="text-sm font-medium">{e.summary}</span>
                <span className="ml-auto rounded bg-surface px-1.5 py-0.5 font-mono text-xs text-fg-muted">
                  {e.scope}
                </span>
              </p>
              <p className="text-sm text-fg-muted">{e.description}</p>
              {e.query?.length ? (
                <p className="text-xs text-fg-muted">
                  Query:{' '}
                  {e.query.map((q) => (
                    <code key={q.name} className="mr-2" title={q.description}>
                      {q.name}
                    </code>
                  ))}
                </p>
              ) : null}
              {e.idempotencyKey === 'required' ? (
                <p className="text-xs text-fg-muted">Needs an Idempotency-Key header.</p>
              ) : null}
              {e.example ? (
                <Code>{`curl -X ${e.method} ${base}${e.path} \\\n  -H "Authorization: Bearer $NUDGELY_KEY" \\\n  -H "Content-Type: application/json" \\${e.idempotencyKey ? `\n  -H "Idempotency-Key: $(uuidgen)" \\` : ''}\n  -d '${JSON.stringify(e.example)}'`}</Code>
              ) : null}
            </article>
          ))}
        </section>
      ))}

      <p className="pt-6 text-sm text-fg-muted">
        Questions?{' '}
        <Link href="/" className="text-primary hover:underline">
          Sign in
        </Link>{' '}
        and write to us from Help.
      </p>
    </>
  );
}
