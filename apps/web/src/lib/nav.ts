import {
  AtSign,
  BarChart3,
  Bot,
  FileText,
  HelpCircle,
  Home,
  Inbox,
  Megaphone,
  Settings,
  Users,
  UsersRound,
  Workflow,
  type LucideIcon,
} from 'lucide-react';

/** The top-level areas (doc 09 §3.1), in order of use. `sprint` = where doc 16 plans the first slice. */
export interface NavArea {
  slug: string;
  label: string;
  icon: LucideIcon;
  description: string;
  sprint: string;
}

export const NAV_AREAS: NavArea[] = [
  {
    slug: '',
    label: 'Home',
    icon: Home,
    description: 'Setup checklist, then a daily summary.',
    sprint: 'S6',
  },
  {
    slug: 'journeys',
    label: 'Journeys',
    icon: Workflow,
    description: 'Automated flows: abandoned cart, COD, welcome and more.',
    sprint: 'S3–S5',
  },
  {
    slug: 'campaigns',
    label: 'Campaigns',
    icon: Megaphone,
    description: 'One-time broadcasts to a segment on WhatsApp or email.',
    sprint: 'S3',
  },
  {
    slug: 'audience',
    label: 'Audience',
    icon: Users,
    description: 'Contacts, segments, consent and suppression.',
    sprint: 'S2–S3',
  },
  {
    slug: 'templates',
    label: 'Templates',
    icon: FileText,
    description: 'WhatsApp and email templates with live preview.',
    sprint: 'S2',
  },
  {
    slug: 'inbox',
    label: 'Inbox',
    icon: Inbox,
    description: 'WhatsApp chats with your customers: replies, button taps and opt-outs.',
    sprint: 'S3',
  },
  {
    slug: 'groups',
    label: 'WhatsApp groups',
    icon: UsersRound,
    description:
      'Small WhatsApp groups for VIPs, launches and workshops: invite link, posts and members.',
    sprint: 'H3',
  },
  {
    slug: 'instagram',
    label: 'Instagram',
    icon: AtSign,
    description: 'Instagram DMs in the inbox, and an automatic DM when someone comments a keyword.',
    sprint: 'C1',
  },
  {
    slug: 'ai',
    label: 'AI assistant',
    icon: Bot,
    description: 'Auto-replies on WhatsApp with your knowledge base and customer memory.',
    sprint: 'P2',
  },
  {
    slug: 'analytics',
    label: 'Analytics',
    icon: BarChart3,
    description: 'Attributed revenue, recovery rate, delivery and costs.',
    sprint: 'S6',
  },
  {
    slug: 'settings',
    label: 'Settings',
    icon: Settings,
    description: 'Workspace, channels, store, team, compliance, billing, developer.',
    sprint: 'S1–S5',
  },
  {
    slug: 'help',
    label: 'Help',
    icon: HelpCircle,
    description: 'Docs, status page and support.',
    sprint: 'S6',
  },
];

export function findArea(slug: string): NavArea | undefined {
  return NAV_AREAS.find((a) => a.slug === slug);
}
