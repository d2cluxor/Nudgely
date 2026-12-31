import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { TopBar } from '@/components/top-bar';

// Settings index (doc 09 §5.9). Team, audit log, store, channels, payments, sending rules, compliance, webhooks and attribution are live; the rest arrive with their sprints (doc 16).
const SECTIONS = [
  { href: 'team', label: 'Team', description: 'Members, roles and invitations.', live: true },
  {
    href: 'team/access-review',
    label: 'Team access review',
    description: 'Every 3 months, check who can use this brand.',
    live: true,
  },
  {
    href: 'agency',
    label: 'Agency',
    description: 'Link the agency that runs your marketing and choose what it can do.',
    live: true,
  },
  {
    href: 'loyalty',
    label: 'Loyalty',
    description: 'Connect Nector and message customers about points, coupons and tiers.',
    live: true,
  },
  {
    href: 'integrations',
    label: 'Integrations',
    description: 'Shiprocket delivery issues, GoKwik and Shopflo carts, Judge.me reviews.',
    live: true,
  },
  {
    href: 'notifications',
    label: 'Phone and notifications',
    description: 'Install Nudgely on your phone and get a ping for new chats.',
    live: true,
  },
  {
    href: 'alerts',
    label: 'Alerts and safety brake',
    description: 'Get told when sending stops or fails, and pause risky campaigns by themselves.',
    live: true,
  },
  {
    href: 'phone-app',
    label: 'Phone app',
    description: 'Link the Nudgely phone app and reply to customers on the go.',
    live: true,
  },
  { href: 'audit', label: 'Audit log', description: 'Who changed what, and when.', live: true },
  {
    href: 'store',
    label: 'Store',
    description: 'Shopify connection, sync health and cash-on-delivery names.',
    live: true,
  },
  {
    href: 'channels',
    label: 'Channels',
    description: 'WhatsApp number and email domain.',
    live: true,
  },
  {
    href: 'grow',
    label: 'Get subscribers',
    description: 'WhatsApp links, QR codes for packaging, and a chat button for your website.',
    live: true,
  },
  {
    href: 'grow/links',
    label: 'Short links and QR posters',
    description: 'Your own short links with click counts, and printable QR posters with your logo.',
    live: true,
  },
  {
    href: 'grow/popups',
    label: 'Pop-ups',
    description:
      'Sign-up pop-ups for your website: spin to win, exit intent, back in stock, with A/B tests.',
    live: true,
  },
  {
    href: 'chat-menu',
    label: 'Chat menu',
    description: 'Tap-to-choose WhatsApp menu: track order, returns, talk to a person.',
    live: true,
  },
  {
    href: 'voice-agent',
    label: 'Voice agent',
    description: 'AI that answers WhatsApp calls and calls customers to confirm COD orders.',
    live: true,
  },
  {
    href: 'payments',
    label: 'Payments',
    description:
      'Pay inside WhatsApp, and Razorpay, Cashfree or PayU for COD-to-prepaid links and refunds.',
    live: true,
  },
  {
    href: 'sending',
    label: 'Sending rules',
    description: 'Quiet hours and how many marketing messages a customer can get.',
    live: true,
  },
  {
    href: 'webhooks',
    label: 'Webhooks',
    description: 'Send COD, reply and consent events to your own systems.',
    live: true,
  },
  {
    href: 'attribution',
    label: 'Attribution',
    description: 'How orders are credited to messages: click window and revenue.',
    live: true,
  },
  {
    href: 'ads',
    label: 'Ads',
    description: 'Meta ad account and daily cap for promoting winning messages as ads.',
    live: true,
  },
  {
    href: 'compliance',
    label: 'Compliance',
    description: 'Consent notices, order-update consent, opting out.',
    live: true,
  },
  {
    href: 'privacy',
    label: 'Privacy (DPDP)',
    description: 'Data Processing Agreement, consent register, customer requests, breach notices.',
    live: true,
  },
  {
    href: 'billing',
    label: 'Billing',
    description: 'Plan, usage, wallet and GST invoices.',
    live: true,
  },
  {
    href: 'developer',
    label: 'Developer',
    description: 'API keys for the REST API, and AI assistants connected with sign-in.',
    live: true,
  },
  {
    href: 'offers',
    label: 'Codes, reorders and recommendations',
    description: 'Unique discount codes, reorder reminders and products picked for each customer.',
    live: true,
  },
  {
    href: 'reviews',
    label: 'Reviews',
    description: 'Ask for star reviews on WhatsApp after delivery and send them all to Judge.me.',
    live: true,
  },
  {
    href: 'subscriptions',
    label: 'Subscriptions',
    description: 'Refills on a schedule with UPI Autopay through your own gateway.',
    live: true,
  },
  {
    href: 'data-export',
    label: 'Data export',
    description: 'Copy your data to BigQuery or Amazon S3 every day or hour.',
    live: true,
  },
  {
    href: 'benchmarks',
    label: 'Benchmarks',
    description: 'Your category for “You vs similar brands”, and whether you take part.',
    live: true,
  },
];

export default async function SettingsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return (
    <>
      <TopBar title="Settings" />
      <main className="p-4 lg:p-6">
        <ul className="max-w-2xl divide-y divide-border rounded-lg border border-border bg-surface">
          {SECTIONS.map((s) => (
            <li key={s.href}>
              {s.live ? (
                <Link
                  href={`/w/${slug}/settings/${s.href}`}
                  className="flex min-h-14 items-center gap-3 px-4 hover:bg-surface-2"
                >
                  <span className="flex-1">
                    <span className="block font-medium">{s.label}</span>
                    <span className="block text-sm text-fg-muted">{s.description}</span>
                  </span>
                  <ChevronRight aria-hidden className="size-4 text-fg-muted" />
                </Link>
              ) : (
                <div className="flex min-h-14 items-center gap-3 px-4">
                  <span className="flex-1">
                    <span className="block font-medium text-fg-muted">{s.label}</span>
                    <span className="block text-sm text-fg-subtle">{s.description}</span>
                  </span>
                  <span className="text-xs text-fg-subtle">Coming soon</span>
                </div>
              )}
            </li>
          ))}
        </ul>
      </main>
    </>
  );
}
