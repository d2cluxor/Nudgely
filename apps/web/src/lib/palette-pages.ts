import { can, type Permission, type WorkspaceRole } from '@nudgely/core';

/**
 * Places the command palette can jump to (doc 09 §4.2 "Navigate" and "Create"). `perms` lists
 * permissions of which the role needs at least one; it mirrors the check on the page itself,
 * so nobody is offered a page that answers "not found".
 */
export interface PalettePage {
  group: 'Go to' | 'Create';
  label: string;
  path: string;
  keywords?: string;
  perms?: Permission[];
}

const PAGES: PalettePage[] = [
  { group: 'Go to', label: 'Home', path: '', keywords: 'dashboard setup checklist' },
  {
    group: 'Go to',
    label: 'Guided setup',
    path: '/setup',
    keywords: 'onboarding wizard getting started connect',
  },
  {
    group: 'Go to',
    label: 'Journeys',
    path: '/journeys',
    keywords: 'automation flows',
    perms: ['journeys.read'],
  },
  {
    group: 'Go to',
    label: 'Campaigns',
    path: '/campaigns',
    keywords: 'broadcast',
    perms: ['campaigns.read'],
  },
  {
    group: 'Go to',
    label: 'Contacts',
    path: '/audience',
    keywords: 'audience customers people',
    perms: ['contacts.read'],
  },
  {
    group: 'Go to',
    label: 'Segments',
    path: '/audience/segments',
    keywords: 'audience lists',
    perms: ['segments.read'],
  },
  {
    group: 'Go to',
    label: 'RFM customer groups',
    path: '/audience/rfm',
    keywords: 'recency frequency',
    perms: ['segments.read'],
  },
  {
    group: 'Go to',
    label: 'Templates',
    path: '/templates',
    keywords: 'messages whatsapp',
    perms: ['templates.read'],
  },
  {
    group: 'Go to',
    label: 'Email templates',
    path: '/templates/email',
    keywords: 'email design newsletter',
    perms: ['templates.read'],
  },
  {
    group: 'Go to',
    label: 'SMS templates',
    path: '/templates/sms',
    keywords: 'sms text dlt msg91 fallback',
    perms: ['templates.read'],
  },
  {
    group: 'Go to',
    label: 'Template library',
    path: '/templates/library',
    keywords: 'ready made premade examples festive diwali offers',
    perms: ['templates.read'],
  },
  {
    group: 'Go to',
    label: 'Inbox',
    path: '/inbox',
    keywords: 'replies chats whatsapp opt-outs',
    perms: ['timeline.read'],
  },
  {
    group: 'Go to',
    label: 'AI assistant',
    path: '/ai',
    keywords: 'chatbot auto reply knowledge base faq memory bot',
    perms: ['workspace.settings.read'],
  },
  {
    group: 'Go to',
    label: 'Conversation analytics',
    path: '/ai/insights',
    keywords: 'ai resolution handover topics sentiment unanswered questions copilot',
    perms: ['analytics.read'],
  },
  {
    group: 'Go to',
    label: 'Blue tick guide',
    path: '/settings/channels/blue-tick',
    keywords: 'green tick official business account oba verified badge',
    perms: ['channels.read'],
  },
  {
    group: 'Go to',
    label: 'Payments (Razorpay, Cashfree, PayU)',
    path: '/settings/payments',
    keywords: 'razorpay cashfree payu payment link gateway prepaid upi cod to prepaid refund',
    perms: ['workspace.settings.read'],
  },

  {
    group: 'Go to',
    label: 'COD orders',
    path: '/cod',
    keywords: 'cash on delivery confirm',
    perms: ['cod.read'],
  },
  {
    group: 'Go to',
    label: 'Analytics: revenue',
    path: '/analytics',
    keywords: 'attribution reports',
    perms: ['analytics.read'],
  },
  {
    group: 'Go to',
    label: 'Analytics: delivery and failures',
    path: '/analytics?view=delivery',
    keywords: 'errors skipped reports',
    perms: ['analytics.read'],
  },
  { group: 'Go to', label: 'Notifications', path: '/notifications', keywords: 'alerts bell' },
  { group: 'Go to', label: 'Settings', path: '/settings' },
  { group: 'Go to', label: 'Team', path: '/settings/team', keywords: 'members roles invite' },
  {
    group: 'Go to',
    label: 'WhatsApp and channels',
    path: '/settings/channels',
    keywords: 'number phone',
    perms: ['channels.read'],
  },
  {
    group: 'Go to',
    label: 'Shopify store',
    path: '/settings/store',
    keywords: 'connect sync',
    perms: ['stores.read'],
  },
  {
    group: 'Go to',
    label: 'Compliance',
    path: '/settings/compliance',
    keywords: 'consent notice erasure privacy dpdp',
    perms: ['workspace.settings.read'],
  },
  {
    group: 'Go to',
    label: 'Sending rules',
    path: '/settings/sending',
    keywords: 'quiet hours frequency cap limits',
    perms: ['workspace.settings.read'],
  },
  {
    group: 'Go to',
    label: 'Attribution settings',
    path: '/settings/attribution',
    keywords: 'window model',
    perms: ['workspace.settings.read'],
  },
  {
    group: 'Go to',
    label: 'Webhooks',
    path: '/settings/webhooks',
    keywords: 'developer endpoints',
    perms: ['webhooks.manage'],
  },
  {
    group: 'Go to',
    label: 'Audit log',
    path: '/settings/audit',
    keywords: 'history changes',
    perms: ['audit.read', 'audit.read_developer'],
  },
  {
    group: 'Create',
    label: 'New campaign',
    path: '/campaigns#new-title',
    keywords: 'broadcast send',
    perms: ['campaigns.write'],
  },
  {
    group: 'Create',
    label: 'New journey from a playbook',
    path: '/journeys/new',
    keywords: 'automation abandoned cart cod welcome',
    perms: ['playbooks.install'],
  },
  {
    group: 'Create',
    label: 'New template',
    path: '/templates#new-title',
    keywords: 'message',
    perms: ['templates.write'],
  },
  {
    group: 'Create',
    label: 'New segment',
    path: '/audience/segments/new',
    keywords: 'list audience',
    perms: ['segments.write'],
  },
  {
    group: 'Create',
    label: 'Import contacts from CSV',
    path: '/audience/import',
    keywords: 'upload file',
    perms: ['contacts.import'],
  },
  {
    group: 'Create',
    label: 'Invite a teammate',
    path: '/settings/team',
    keywords: 'member',
    perms: ['members.manage'],
  },
];

export function palettePages(role: WorkspaceRole, slug: string): PalettePage[] {
  return PAGES.filter((p) => !p.perms || p.perms.some((perm) => can(role, perm))).map((p) => ({
    ...p,
    path: `/w/${slug}${p.path}`,
  }));
}

/** Every word typed must appear in the label or keywords. */
export function matchesPage(p: PalettePage, q: string): boolean {
  const hay = `${p.label} ${p.keywords ?? ''}`.toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}
