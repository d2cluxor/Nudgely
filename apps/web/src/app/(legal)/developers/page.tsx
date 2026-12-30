import type { Metadata } from 'next';
import Link from 'next/link';
import { API_ENDPOINTS, MCP_RATE_LIMIT, MCP_TOOLS, SCOPE_GROUPS } from '@nudgely/core';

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
  const mcpUrl = base.replace(/\/v1$/, '/mcp');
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
        address is <code>{mcpUrl}</code> (Streamable HTTP). It uses the same keys and permissions as
        the REST API: make a key in <strong>Settings → Developer</strong> with only the permissions
        the assistant needs, and send it as <code>Authorization: Bearer pk_live_…</code>.
      </p>
      <p>
        <strong>An assistant never sends anything.</strong> <code>draft_campaign</code> makes a
        draft, and <code>submit_campaign_for_approval</code> puts it in the approval queue. A
        campaign made through MCP always waits for an owner or admin to approve it in Nudgely, even
        if your brand has approvals switched off. Every change is in the activity log as “API key …
        via MCP”. Each key may make {MCP_RATE_LIMIT.limit} MCP calls a minute, on top of the
        workspace’s API limit. Without the <code>contacts:read</code> permission, names and numbers
        in inbox results are masked and message text is hidden.
      </p>
      <ul>
        {MCP_TOOLS.map((t) => (
          <li key={t.name}>
            <code>{t.name}</code> ({t.scopes.join(', ')}): {t.description}
          </li>
        ))}
      </ul>
      <h3 className="pt-2 text-h3 font-semibold">Claude</h3>
      <p>
        On claude.ai (Pro, Max, Team or Enterprise):{' '}
        <strong>Settings → Connectors → Add custom connector</strong>, name it Nudgely and paste the
        address. Custom connectors there sign in with OAuth, which Nudgely does not offer yet. Until
        it does, use Claude Desktop or Claude Code with your key:
      </p>
      <Code>{`claude mcp add --transport http nudgely ${mcpUrl} \\\n  --header "Authorization: Bearer $NUDGELY_KEY"`}</Code>
      <Code>{`// Claude Desktop: Settings → Developer → Edit config (claude_desktop_config.json)\n{\n  "mcpServers": {\n    "nudgely": {\n      "command": "npx",\n      "args": ["-y", "mcp-remote", "${mcpUrl}", "--header", "Authorization:Bearer \${NUDGELY_KEY}"],\n      "env": { "NUDGELY_KEY": "pk_live_…" }\n    }\n  }\n}`}</Code>
      <h3 className="pt-2 text-h3 font-semibold">ChatGPT</h3>
      <p>
        Turn on <strong>Settings → Apps &amp; Connectors → Advanced → Developer mode</strong>, then{' '}
        <strong>Create</strong> a connector with the address above. ChatGPT asks for OAuth or no
        sign-in; until Nudgely offers OAuth, use the OpenAI Responses API or Agents SDK, which
        accept a bearer key for a remote MCP server (<code>server_url</code> plus an{' '}
        <code>authorization</code> header).
      </p>
      <p>
        Test it with the MCP Inspector: <code>npx @modelcontextprotocol/inspector</code>, choose
        Streamable HTTP, paste the address and add the Authorization header. Use a{' '}
        <code>pk_test_</code> key while you try things: it stores nothing.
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
