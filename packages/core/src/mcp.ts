/**
 * The Nudgely MCP server (A3): a remote MCP server at /mcp for Claude, ChatGPT and other AI
 * assistants, on top of the public API v1. Pure catalog and helpers; the server itself (official
 * MCP TypeScript SDK) lives in apps/web/src/lib/mcp and the data in @nudgely/db.
 *
 * Rules:
 *  - Auth is an API key (Authorization: Bearer pk_live_…), with the key's own scopes. OAuth 2.1
 *    can come later; a key keeps one brand per connection and is easy to revoke.
 *  - Tools are small and task-shaped (not one per endpoint). Reads run freely within scope.
 *  - Nothing sends. draft_campaign only makes a draft; submit_campaign_for_approval puts it in the
 *    approval queue, and a person (owner or admin) must approve it in Nudgely, even when the
 *    brand has approval switched off.
 *  - Personal data is masked unless the key may read contacts (contacts:read).
 */
import type { ApiScope } from './api-scopes';

export const MCP_SERVER_NAME = 'nudgely';
export const MCP_SERVER_VERSION = '1.0.0';

/** Tool calls per key per minute (on top of the workspace's REST API limit). */
export const MCP_RATE_LIMIT = { limit: 60, windowSeconds: 60 } as const;
/** Largest JSON-RPC body /mcp accepts. */
export const MCP_MAX_BODY = 256_000;

export interface McpToolInfo {
  name: string;
  title: string;
  /** Scopes the key needs (all of them). */
  scopes: ApiScope[];
  readOnly: boolean;
  /** Changes or removes data the user may not get back (none of ours do). */
  destructive: boolean;
  /** Calling it twice with the same input has no extra effect. */
  idempotent: boolean;
  description: string;
}

export const MCP_TOOLS: readonly McpToolInfo[] = [
  {
    name: 'find_contacts',
    title: 'Find contacts',
    scopes: ['contacts:read'],
    readOnly: true,
    destructive: false,
    idempotent: true,
    description:
      'Search the brand’s contacts by name, phone, email or tag. Returns up to 25 matches with their WhatsApp consent. Use get_contact_summary for one contact’s details.',
  },
  {
    name: 'get_contact_summary',
    title: 'Contact summary',
    scopes: ['contacts:read'],
    readOnly: true,
    destructive: false,
    idempotent: true,
    description:
      'One contact: consent per channel, orders and spend, recent orders and recent messages (when the key may read them).',
  },
  {
    name: 'list_segments',
    title: 'List segments',
    scopes: ['segments:read'],
    readOnly: true,
    destructive: false,
    idempotent: true,
    description: 'Saved audiences (segments) with their size. Use a segment id in draft_campaign.',
  },
  {
    name: 'create_segment',
    title: 'Create a segment',
    scopes: ['segments:write'],
    readOnly: false,
    destructive: false,
    idempotent: false,
    description:
      'Make a saved audience from rules, e.g. {"match":"all","rules":[{"field":"tag","op":"has","value":"vip"}]}. Sends nothing.',
  },
  {
    name: 'list_templates',
    title: 'List WhatsApp templates',
    scopes: ['templates:read'],
    readOnly: true,
    destructive: false,
    idempotent: true,
    description:
      'WhatsApp message templates with status (only approved ones can be sent), category and body text.',
  },
  {
    name: 'draft_campaign',
    title: 'Draft a campaign',
    scopes: ['campaigns:write'],
    readOnly: false,
    destructive: false,
    idempotent: false,
    description:
      'Create a WhatsApp campaign DRAFT for a segment and an approved template. It does not send. To send, call submit_campaign_for_approval; a person must approve it in Nudgely.',
  },
  {
    name: 'submit_campaign_for_approval',
    title: 'Ask for approval to send',
    scopes: ['campaigns:write'],
    readOnly: false,
    destructive: false,
    idempotent: false,
    description:
      'Run the pre-send checks on a draft and put it in the approval queue. It never sends: an owner or admin must approve it in Nudgely first, whatever the brand’s approval setting.',
  },
  {
    name: 'get_campaign_results',
    title: 'Campaign results',
    scopes: ['analytics:read'],
    readOnly: true,
    destructive: false,
    idempotent: true,
    description:
      'Status, delivery, read and click rates, why messages were skipped or failed, and attributed orders for one campaign.',
  },
  {
    name: 'analytics_summary',
    title: 'Analytics summary',
    scopes: ['analytics:read'],
    readOnly: true,
    destructive: false,
    idempotent: true,
    description:
      'Messages by channel, attributed revenue, COD confirmations and cart recoveries for a date range (default: last 30 days).',
  },
  {
    name: 'list_journeys',
    title: 'List journeys',
    scopes: ['journeys:read'],
    readOnly: true,
    destructive: false,
    idempotent: true,
    description:
      'Automated journeys (abandoned cart, COD confirmation, welcome…), whether each is on, and how many customers started each. Customers skipped because the other reorder journey already reminded them are counted separately (skipped_other_reorder_journey), never as started.',
  },
  {
    name: 'inbox_recent_conversations',
    title: 'Recent inbox chats',
    scopes: ['messages:read'],
    readOnly: true,
    destructive: false,
    idempotent: true,
    description:
      'The latest WhatsApp chats: last message, whether the customer waits for a reply, and if the AI handed it to a person. Names, numbers and typed text are masked unless the key may read contacts.',
  },
];

export const MCP_TOOL_NAMES = MCP_TOOLS.map((t) => t.name);
export type McpToolName = (typeof MCP_TOOLS)[number]['name'];

export function mcpTool(name: string): McpToolInfo | undefined {
  return MCP_TOOLS.find((t) => t.name === name);
}

/** The scopes a key lacks for a tool ([] when it may call it). */
export function mcpMissingScopes(granted: readonly string[], tool: McpToolInfo): ApiScope[] {
  return tool.scopes.filter((s) => !granted.includes(s));
}

/** Tools a key can use (shown in tools/list, so the assistant never sees tools it can't call). */
export function mcpToolsFor(granted: readonly string[]): McpToolInfo[] {
  return MCP_TOOLS.filter((t) => mcpMissingScopes(granted, t).length === 0);
}

// -- masking -------------------------------------------------------------------------------

/** "Asha Rao" → "A. R." */
export function maskName(name: string | null | undefined): string | null {
  if (!name?.trim()) return null;
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 3)
    .map((w) => `${[...w][0]!.toUpperCase()}.`)
    .join(' ');
}

const EMAIL_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// 7+ digits, allowing spaces, dashes, dots and a leading +.
const PHONE_IN_TEXT = /\+?\d[\d\s().-]{5,}\d/g;

/** Removes emails and phone-like numbers from free text (customer messages). */
export function redactContactDetails(text: string): string {
  return text
    .replace(EMAIL_IN_TEXT, '[email]')
    .replace(PHONE_IN_TEXT, (m) => (m.replace(/\D/g, '').length >= 7 ? '[number]' : m));
}

/** "+919812345678" → "+91•••••5678" */
export function maskPhoneE164(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const d = phone.replace(/\D/g, '');
  if (d.length <= 4) return '••••';
  const cc = phone.startsWith('+91') ? '+91' : phone.startsWith('+') ? '+' : '';
  return `${cc}•••••${d.slice(-4)}`;
}

/** "asha.rao@gmail.com" → "a•••@gmail.com" */
export function maskEmailAddress(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.lastIndexOf('@');
  return at < 1 ? '•••' : `${email[0]}•••${email.slice(at)}`;
}

/** The audit label for something a key did through MCP. */
export function mcpActorLabel(prefix: string): string {
  return `API key ${prefix} via MCP`;
}
