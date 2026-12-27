import type { ApiScope } from './api-scopes';

/**
 * The public REST API v1 described once (BUILD-PLAN B5): served as OpenAPI 3.1 at
 * /v1/openapi.json and rendered on the /developers page.
 */
export interface EndpointDoc {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  summary: string;
  description: string;
  scope: ApiScope;
  tag: string;
  idempotencyKey?: 'required' | 'optional';
  query?: Array<{ name: string; description: string; type?: 'string' | 'integer' }>;
  body?: Record<string, unknown>;
  example?: unknown;
  responses: Record<string, string>;
}

const listQuery = [
  { name: 'limit', description: 'Items per page, 1–200 (default 50).', type: 'integer' as const },
  { name: 'cursor', description: 'The next_cursor of the previous page.' },
];
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
});
const str = (description: string, extra: Record<string, unknown> = {}) => ({
  type: 'string',
  description,
  ...extra,
});

export const API_ENDPOINTS: EndpointDoc[] = [
  {
    method: 'GET',
    path: '/workspace',
    tag: 'Workspace',
    scope: 'contacts:read',
    summary: 'The key’s workspace',
    description:
      'The brand this key belongs to, whether it is live or test, its rate limit and its scopes. Any valid key can call it.',
    responses: { '200': 'Workspace' },
  },
  {
    method: 'GET',
    path: '/contacts',
    tag: 'Contacts',
    scope: 'contacts:read',
    summary: 'List contacts',
    description: 'Newest first. Filter by an exact phone or email to look one person up.',
    query: [
      ...listQuery,
      { name: 'phone', description: 'E.164 or a 10-digit Indian mobile.' },
      { name: 'email', description: 'Exact email.' },
      { name: 'tag', description: 'Only contacts with this tag.' },
      { name: 'updated_after', description: 'ISO 8601 time.' },
    ],
    responses: { '200': 'List of Contact' },
  },
  {
    method: 'POST',
    path: '/contacts',
    tag: 'Contacts',
    scope: 'contacts:write',
    summary: 'Create or update a contact',
    idempotencyKey: 'optional',
    description:
      'Matches on phone, email or shopify_customer_id and merges into the existing contact; 201 when created, 200 when updated. This never grants consent: record that with POST /contacts/{id}/consents.',
    body: obj({
      phone: str('Mobile number, E.164 (+919812345678) or 10 digits.'),
      email: str('Email address.'),
      shopify_customer_id: str('Shopify customer id.'),
      first_name: str('First name.'),
      last_name: str('Last name.'),
      tags: { type: 'array', items: { type: 'string' }, description: 'Tags to add.' },
      birthday: str(
        'YYYY-MM-DD, or --MM-DD without the year. Starts the birthday journey on the day.',
      ),
      attributes: {
        type: 'object',
        description: 'Your own fields (8 KB at most), merged into existing ones.',
      },
    }),
    example: {
      phone: '+919812345678',
      first_name: 'Asha',
      tags: ['vip'],
      attributes: { loyalty_tier: 'gold' },
    },
    responses: { '200': 'Contact (updated)', '201': 'Contact (created)', '400': 'Error' },
  },
  {
    method: 'GET',
    path: '/contacts/{id}',
    tag: 'Contacts',
    scope: 'contacts:read',
    summary: 'Get a contact',
    description: 'One contact with its current consent per channel.',
    responses: { '200': 'Contact', '404': 'Error' },
  },
  {
    method: 'PATCH',
    path: '/contacts/{id}',
    tag: 'Contacts',
    scope: 'contacts:write',
    summary: 'Update a contact',
    idempotencyKey: 'optional',
    description:
      'Change names, add or remove tags and merge attributes. Phone and email changes go through POST /contacts.',
    body: obj({
      first_name: str('First name.'),
      last_name: str('Last name.'),
      birthday: str('YYYY-MM-DD or --MM-DD; null removes it.'),
      add_tags: { type: 'array', items: { type: 'string' } },
      remove_tags: { type: 'array', items: { type: 'string' } },
      attributes: { type: 'object' },
    }),
    example: { add_tags: ['repeat_buyer'], attributes: { city: 'Pune' } },
    responses: { '200': 'Contact', '404': 'Error' },
  },
  {
    method: 'GET',
    path: '/contacts/{id}/consents',
    tag: 'Consent',
    scope: 'consents:read',
    summary: 'Consent history',
    description:
      'Current consent per channel and purpose, and every opt-in and opt-out (newest first).',
    responses: { '200': 'Consent summary' },
  },
  {
    method: 'POST',
    path: '/contacts/{id}/consents',
    tag: 'Consent',
    scope: 'consents:write',
    summary: 'Record an opt-in or opt-out',
    idempotencyKey: 'optional',
    description:
      'Appends to the consent log; nothing is overwritten. An opt-in needs notice_version (the consent text the customer saw) and evidence of how they agreed (DPDP Act).',
    body: obj(
      {
        channel: str('whatsapp or email', { enum: ['whatsapp', 'email'] }),
        purpose: str('marketing or transactional', { enum: ['marketing', 'transactional'] }),
        action: str('grant or withdraw', { enum: ['grant', 'withdraw'] }),
        notice_version: str('Version of the consent text shown.'),
        source: str('Where it happened, e.g. checkout.'),
        evidence: { type: 'object', description: 'Proof: page, checkbox text, IP, time…' },
        occurred_at: str('ISO 8601; defaults to now.'),
      },
      ['channel', 'purpose', 'action'],
    ),
    example: {
      channel: 'whatsapp',
      purpose: 'marketing',
      action: 'grant',
      notice_version: 'checkout-v3',
      source: 'checkout',
      evidence: { checkbox: 'Send me offers on WhatsApp', ip: '203.0.113.7' },
    },
    responses: { '201': 'Consent event', '400': 'Error' },
  },
  {
    method: 'POST',
    path: '/messages',
    tag: 'Messages',
    scope: 'messages:send',
    summary: 'Send a WhatsApp template',
    idempotencyKey: 'required',
    description:
      'Queues one approved template to one contact, after the same checks as journeys: consent for the template’s purpose, the suppression list, and for marketing the frequency caps and quiet hours. A blocked send comes back as status "skipped" with skip_reason (202); send "on_block": "error" to get a 422 instead. Values in "variables" win over the template’s own bindings.',
    body: obj(
      {
        contact_id: str('The contact (or use to).', { format: 'uuid' }),
        to: str('Phone of an existing contact.'),
        template: obj({
          name: str('Template name.'),
          language: str('Language code, default en.'),
          id: str('Or the template id.', { format: 'uuid' }),
        }),
        variables: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Slot → value: "body.1", "header.1", "button.0".',
        },
        on_block: str('skip (default) or error', { enum: ['skip', 'error'] }),
      },
      ['template'],
    ),
    example: {
      to: '+919812345678',
      template: { name: 'order_update', language: 'en' },
      variables: { 'body.2': '#1042' },
    },
    responses: { '202': 'Message (queued or skipped)', '400': 'Error', '422': 'Error' },
  },
  {
    method: 'GET',
    path: '/messages',
    tag: 'Messages',
    scope: 'messages:read',
    summary: 'List messages',
    description: 'Every message the brand sent (campaigns, journeys, inbox and API), newest first.',
    query: [
      ...listQuery,
      { name: 'contact_id', description: 'One contact’s messages.' },
      { name: 'status', description: 'queued, sent, delivered, read, failed, skipped…' },
      { name: 'created_after', description: 'ISO 8601 time.' },
    ],
    responses: { '200': 'List of Message' },
  },
  {
    method: 'GET',
    path: '/messages/{id}',
    tag: 'Messages',
    scope: 'messages:read',
    summary: 'Get a message',
    description: 'Status and delivery times of one message.',
    responses: { '200': 'Message', '404': 'Error' },
  },
  {
    method: 'GET',
    path: '/templates',
    tag: 'Templates',
    scope: 'templates:read',
    summary: 'List templates',
    description: 'WhatsApp templates with their Meta status and components.',
    query: [...listQuery, { name: 'status', description: 'approved, submitted, rejected, draft…' }],
    responses: { '200': 'List of Template' },
  },
  {
    method: 'GET',
    path: '/templates/{id}',
    tag: 'Templates',
    scope: 'templates:read',
    summary: 'Get a template',
    description: 'One template.',
    responses: { '200': 'Template', '404': 'Error' },
  },
  {
    method: 'POST',
    path: '/templates',
    tag: 'Templates',
    scope: 'templates:write',
    summary: 'Create a template draft',
    idempotencyKey: 'optional',
    description:
      'A WhatsApp template draft, built like the template editor: header, body with {{1}} variables, footer, buttons and a sample (and optional contact field) for each variable. Saved even with problems; "problems" lists what must be fixed before it can be submitted.',
    body: obj(
      {
        name: str('Lowercase letters, digits and _ (other characters are converted).'),
        language: str('Language code, e.g. en, hi, en_US (default en).'),
        category: str('marketing, utility or authentication', {
          enum: ['marketing', 'utility', 'authentication'],
        }),
        header: obj({
          type: str('none, text, image, video or document'),
          text: str('Header text (type text), up to 60 characters, one variable at most.'),
          media_file_id: str('An uploaded file id (image, video or document headers).'),
        }),
        body: str('Message text, up to 1,024 characters. Variables are {{1}}, {{2}} …'),
        footer: str('Small grey text, up to 60 characters.'),
        buttons: {
          type: 'array',
          items: obj({
            type: str('quick_reply, url, phone or copy_code'),
            text: str('Button label.'),
            url: str('url buttons: https:// address; may end with {{1}}.'),
            phone: str('phone buttons: number in E.164.'),
            example: str('copy_code buttons: an example code.'),
          }),
        },
        variables: {
          type: 'object',
          description:
            'Per slot ("body.1", "header.1", "button.0.1"): {"sample": "Asha", "binding": "contact.first_name", "fallback": "there"}.',
        },
      },
      ['name', 'category', 'body'],
    ),
    example: {
      name: 'order_update',
      language: 'en',
      category: 'utility',
      body: 'Hi {{1}}, your order is on its way.',
      variables: { 'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' } },
    },
    responses: { '201': 'Template (with problems and warnings)', '400': 'Error', '409': 'Error' },
  },
  {
    method: 'POST',
    path: '/templates/{id}/submit',
    tag: 'Templates',
    scope: 'templates:write',
    summary: 'Submit a template to Meta',
    idempotencyKey: 'optional',
    description:
      'Sends the current version to WhatsApp for approval on a connected number (default: the first one). Needs no problems left. Meta usually decides within minutes to a day; read the status with GET /templates/{id}.',
    body: obj({
      channel_account_id: str('The WhatsApp number (channel account) id. Optional.', {
        format: 'uuid',
      }),
    }),
    responses: { '202': 'Template (submitted)', '404': 'Error', '409': 'Error', '422': 'Error' },
  },
  {
    method: 'POST',
    path: '/events',
    tag: 'Events',
    scope: 'events:write',
    summary: 'Send custom events',
    idempotencyKey: 'required',
    description:
      'Up to 100 events about known contacts (matched by id, phone or email), from the last 7 days. A journey set up from the "Custom event (API)" playbook with the same name starts for each one; "variables" fill its template slots.',
    body: obj(
      {
        events: {
          type: 'array',
          items: obj(
            {
              name: str('lowercase, e.g. loyalty.tier_upgraded'),
              contact: obj({ id: str('Contact id'), phone: str('Phone'), email: str('Email') }),
              properties: { type: 'object' },
              variables: {
                type: 'object',
                additionalProperties: { type: 'string' },
                description:
                  'Template slot → value for the journey message, e.g. {"body.3": "Gold"}.',
              },
              occurred_at: str('ISO 8601'),
            },
            ['name', 'contact'],
          ),
        },
      },
      ['events'],
    ),
    example: {
      events: [
        {
          name: 'loyalty.tier_upgraded',
          contact: { phone: '+919812345678' },
          properties: { tier: 'gold' },
          variables: { 'body.3': 'you are now a Gold member.' },
        },
      ],
    },
    responses: { '202': 'Event batch' },
  },
  {
    method: 'GET',
    path: '/orders',
    tag: 'Store',
    scope: 'orders:read',
    summary: 'List orders',
    description: 'Orders synced from Shopify, newest first.',
    query: [
      ...listQuery,
      { name: 'contact_id', description: 'One contact’s orders.' },
      { name: 'cod_status', description: 'Cash-on-delivery state.' },
    ],
    responses: { '200': 'List of Order' },
  },
  {
    method: 'GET',
    path: '/orders/{id}',
    tag: 'Store',
    scope: 'orders:read',
    summary: 'Get an order',
    description: 'One order.',
    responses: { '200': 'Order', '404': 'Error' },
  },
  {
    method: 'POST',
    path: '/product-alerts',
    tag: 'Store',
    scope: 'contacts:write',
    summary: 'Notify me when it is back',
    idempotencyKey: 'optional',
    description:
      'Records that a customer wants to hear when a sold-out product is back (or cheaper), for a "Notify me" button on your site. The back-in-stock and price-drop journeys message them once, then the request is closed. Repeating it is harmless (200).',
    body: obj(
      {
        contact: obj({ id: str('Contact id'), phone: str('Phone'), email: str('Email') }),
        product_id: str('Nudgely product id.', { format: 'uuid' }),
        shopify_product_id: str('Or the Shopify product id.'),
        kind: str('back_in_stock (default) or price_drop', {
          enum: ['back_in_stock', 'price_drop'],
        }),
      },
      ['contact'],
    ),
    example: {
      contact: { phone: '+919812345678' },
      shopify_product_id: '7712345678901',
      kind: 'back_in_stock',
    },
    responses: { '201': 'Product alert', '200': 'Product alert (already open)', '404': 'Error' },
  },
  {
    method: 'GET',
    path: '/products',
    tag: 'Store',
    scope: 'products:read',
    summary: 'List products',
    description: 'Products synced from Shopify.',
    query: listQuery,
    responses: { '200': 'List of Product' },
  },
  {
    method: 'GET',
    path: '/campaigns',
    tag: 'Marketing',
    scope: 'campaigns:read',
    summary: 'List campaigns',
    description: 'Campaigns with sent, delivered and read counts.',
    query: listQuery,
    responses: { '200': 'List of Campaign' },
  },
  {
    method: 'GET',
    path: '/campaigns/{id}',
    tag: 'Marketing',
    scope: 'campaigns:read',
    summary: 'Get a campaign',
    description:
      'One campaign with its message counts across all sends (sent, delivered, read, failed, skipped) and clicks and attributed orders.',
    responses: { '200': 'Campaign', '404': 'Error' },
  },
  {
    method: 'POST',
    path: '/campaigns',
    tag: 'Marketing',
    scope: 'campaigns:write',
    summary: 'Create a campaign draft',
    idempotencyKey: 'optional',
    description:
      'A draft to a segment (dynamic, or a static list) with a WhatsApp template or an email. Nothing is sent until you schedule it. The campaign sends from the number its template is approved on.',
    body: obj(
      {
        name: str('Up to 100 characters.'),
        channel: str('whatsapp (default) or email', { enum: ['whatsapp', 'email'] }),
        segment_id: str('Segment or list id.', { format: 'uuid' }),
        template_id: str('WhatsApp template id (whatsapp campaigns).', { format: 'uuid' }),
        email_template_id: str('Email id (email campaigns).', { format: 'uuid' }),
        channel_account_id: str('Optional: the WhatsApp number; must be the template’s.', {
          format: 'uuid',
        }),
        link_url: str('https:// page a tracked-link button opens.'),
        send_at: str('Optional ISO 8601 time to keep with the draft.'),
      },
      ['name', 'segment_id'],
    ),
    example: {
      name: 'Diwali sale',
      segment_id: '0190f0e2-6b7a-7c3e-9a51-2f6d8e1c4b20',
      template_id: '0190f0e2-6b7a-7c3e-9a51-2f6d8e1c4b21',
      link_url: 'https://chai.example/diwali',
    },
    responses: { '201': 'Campaign', '400': 'Error', '404': 'Error' },
  },
  {
    method: 'POST',
    path: '/campaigns/{id}/schedule',
    tag: 'Marketing',
    scope: 'campaigns:send',
    summary: 'Send or schedule a campaign',
    idempotencyKey: 'optional',
    description:
      'Runs the review checks (template approved, number connected, segment, plan paid) and sends now or at send_at. Sends to more than 10,000 people need confirm_recipients equal to the number who will get it. When the brand requires approval, the campaign waits for an owner or admin: status "pending_approval" and approval_required true.',
    body: obj({
      send_at: str('"now" (default) or an ISO 8601 time within 90 days.'),
      confirm_recipients: { type: 'integer', description: 'Large sends: the recipient count.' },
    }),
    example: { send_at: '2026-11-01T10:00:00+05:30' },
    responses: { '200': 'Campaign', '409': 'Error', '422': 'Error' },
  },
  {
    method: 'POST',
    path: '/campaigns/{id}/cancel',
    tag: 'Marketing',
    scope: 'campaigns:send',
    summary: 'Cancel a campaign',
    idempotencyKey: 'optional',
    description:
      'Stops a campaign that is waiting for approval, scheduled, sending or paused. Messages not yet sent are not sent. Cannot be undone.',
    responses: { '200': 'Campaign', '409': 'Error' },
  },
  {
    method: 'GET',
    path: '/segments',
    tag: 'Marketing',
    scope: 'segments:read',
    summary: 'List segments',
    description: 'Saved audiences and their size.',
    query: listQuery,
    responses: { '200': 'List of Segment' },
  },
  {
    method: 'POST',
    path: '/segments',
    tag: 'Marketing',
    scope: 'segments:write',
    summary: 'Create a segment',
    idempotencyKey: 'optional',
    description:
      'An audience from rules, the same rules as the segment builder: {"match": "all" | "any", "rules": [{"field": "tag", "op": "has", "value": "vip"}, …]}; groups can nest. Dynamic segments stay up to date; static ones are a snapshot taken now.',
    body: obj(
      {
        name: str('Up to 100 characters, unique.'),
        description: str('Optional, up to 500 characters.'),
        kind: str('dynamic (default) or static', { enum: ['dynamic', 'static'] }),
        definition: { type: 'object', description: 'The rule tree.' },
      },
      ['name', 'definition'],
    ),
    example: {
      name: 'VIP in Pune',
      definition: {
        match: 'all',
        rules: [
          { field: 'tag', op: 'has', value: 'vip' },
          { field: 'city', op: 'is', value: 'Pune' },
        ],
      },
    },
    responses: { '201': 'Segment', '400': 'Error', '409': 'Error' },
  },
  {
    method: 'GET',
    path: '/segments/{id}/count',
    tag: 'Marketing',
    scope: 'segments:read',
    summary: 'Count a segment',
    description:
      'How many people are in it now, and how many can be reached on WhatsApp and email (with consent, not opted out).',
    responses: { '200': 'Segment count', '404': 'Error' },
  },
  {
    method: 'GET',
    path: '/journeys',
    tag: 'Marketing',
    scope: 'journeys:read',
    summary: 'List journeys',
    description: 'Automations and how many people are in each.',
    query: listQuery,
    responses: { '200': 'List of Journey' },
  },
  {
    method: 'POST',
    path: '/journeys',
    tag: 'Marketing',
    scope: 'journeys:write',
    summary: 'Create a journey',
    idempotencyKey: 'optional',
    description:
      'A journey, switched off. Either from a playbook (playbook key plus a template id for each of its messages) or from a graph in the journey editor’s format ({trigger, nodes, edges, goals}), checked the same way the editor checks it. "problems" lists what must be fixed before it can be turned on.',
    body: obj({
      name: str('2 to 80 characters (required with definition).'),
      playbook: str('A playbook key, e.g. abandoned_cart_3_step, cod_confirmation, api_event.'),
      templates: { type: 'object', description: 'Playbook message key → template id.' },
      session_texts: { type: 'object', description: 'Playbook reply key → text (optional).' },
      event_name: str('api_event playbook: the event name that starts it.'),
      messages: { type: 'integer', description: 'Welcome series: 1 or 3 messages.' },
      definition: { type: 'object', description: 'The journey graph.' },
    }),
    example: {
      playbook: 'api_event',
      event_name: 'loyalty.tier_upgraded',
      templates: { custom_event_message: '0190f0e2-6b7a-7c3e-9a51-2f6d8e1c4b21' },
    },
    responses: { '201': 'Journey', '400': 'Error', '409': 'Error' },
  },
  {
    method: 'POST',
    path: '/journeys/{id}/activate',
    tag: 'Marketing',
    scope: 'journeys:publish',
    summary: 'Turn a journey on',
    idempotencyKey: 'optional',
    description:
      'Publishes its latest version. It must pass the go-live checks: every template approved and a WhatsApp number connected.',
    responses: { '200': 'Journey', '404': 'Error', '422': 'Error' },
  },
  {
    method: 'POST',
    path: '/journeys/{id}/pause',
    tag: 'Marketing',
    scope: 'journeys:publish',
    summary: 'Pause a journey',
    idempotencyKey: 'optional',
    description: 'No one new starts it; people already in it wait until it is turned on again.',
    responses: { '200': 'Journey', '404': 'Error', '409': 'Error' },
  },
  {
    method: 'GET',
    path: '/analytics/summary',
    tag: 'Analytics',
    scope: 'analytics:read',
    summary: 'Numbers for a date range',
    description:
      'Messages sent, delivered, read and failed per channel; orders and revenue attributed to campaigns and journeys (last click); COD confirmations; abandoned and recovered carts. Default: the last 30 days; at most 366 days.',
    query: [
      { name: 'from', description: 'YYYY-MM-DD (IST day) or ISO 8601 time.' },
      { name: 'to', description: 'YYYY-MM-DD (IST day, inclusive) or ISO 8601 time.' },
    ],
    responses: { '200': 'Analytics summary', '400': 'Error' },
  },
  {
    method: 'GET',
    path: '/analytics/campaigns/{id}',
    tag: 'Analytics',
    scope: 'analytics:read',
    summary: 'Campaign results',
    description:
      'Delivery and read rates, why messages were not sent, failures by code, clicks and attributed orders for one campaign.',
    responses: { '200': 'Campaign analytics', '404': 'Error' },
  },
];

const errorSchema = obj({
  error: obj({
    type: str(
      'invalid_request, authentication_error, permission_error, not_found, conflict, unprocessable, rate_limited, api_error',
    ),
    code: str('Machine-readable reason, e.g. invalid_phone.'),
    message: str('What went wrong, in plain words.'),
    param: str('The field at fault, if any.'),
    request_id: str('Quote this when you contact support.'),
  }),
});

/** OpenAPI 3.1 document for the endpoints above. */
export function openApiDocument(baseUrl: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const e of API_ENDPOINTS) {
    const params: unknown[] = [];
    for (const m of e.path.matchAll(/\{(\w+)\}/g))
      params.push({
        name: m[1],
        in: 'path',
        required: true,
        schema: { type: 'string', format: 'uuid' },
      });
    for (const q of e.query ?? [])
      params.push({
        name: q.name,
        in: 'query',
        description: q.description,
        schema: { type: q.type ?? 'string' },
      });
    if (e.idempotencyKey)
      params.push({
        name: 'Idempotency-Key',
        in: 'header',
        required: e.idempotencyKey === 'required',
        description:
          'A unique value (UUID) per request; a retry with the same key returns the first response.',
        schema: { type: 'string', minLength: 8, maxLength: 200 },
      });
    const responses: Record<string, unknown> = {};
    for (const [code, what] of Object.entries(e.responses))
      responses[code] = {
        description: what,
        content: {
          'application/json': {
            schema: what === 'Error' ? { $ref: '#/components/schemas/Error' } : { type: 'object' },
          },
        },
      };
    responses['401'] = {
      description: 'Missing, wrong, revoked or expired key',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
    };
    responses['429'] = {
      description: 'Rate limit reached: wait Retry-After seconds',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
    };
    paths[e.path] ??= {};
    paths[e.path]![e.method.toLowerCase()] = {
      operationId: `${e.method.toLowerCase()}${e.path
        .replace(/\{id\}/g, 'ById')
        .replace(/\/(\w)/g, (_m, c: string) => c.toUpperCase())
        .replace(/\W/g, '')}`,
      summary: e.summary,
      description: `${e.description}\n\nScope: \`${e.scope}\`.`,
      tags: [e.tag],
      'x-scope': e.scope,
      ...(params.length ? { parameters: params } : {}),
      ...(e.body
        ? {
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: e.body,
                  ...(e.example ? { example: e.example } : {}),
                },
              },
            },
          }
        : {}),
      responses,
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Nudgely API',
      version: '1.0.0',
      description:
        'Connect your own systems to contacts, consent, WhatsApp messages and events. Authenticate with a key from Settings → Developer: `Authorization: Bearer pk_live_…`. Test keys (`pk_test_…`) run every check without storing or sending anything.',
    },
    servers: [{ url: `${baseUrl.replace(/\/$/, '')}/v1` }],
    security: [{ bearer: [] }],
    components: {
      securitySchemes: {
        bearer: {
          type: 'http',
          scheme: 'bearer',
          description: 'An API key from Settings → Developer.',
        },
      },
      schemas: { Error: errorSchema },
    },
    paths,
  };
}
