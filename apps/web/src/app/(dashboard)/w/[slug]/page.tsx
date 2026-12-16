import { Circle } from 'lucide-react';
import { TopBar } from '@/components/top-bar';

// Onboarding checklist (doc 09 §7.2). Static until the steps exist.
const STEPS = [
  'Connect your Shopify store',
  'Connect your WhatsApp number',
  'Turn on abandoned cart recovery',
  'Send a test message to your phone',
  'Invite your team',
];

export default function HomePage() {
  return (
    <>
      <TopBar title="Home" />
      <main className="p-4 lg:p-6">
        <section
          className="max-w-2xl rounded-lg border border-border bg-surface p-6 shadow-sm"
          aria-labelledby="setup-title"
        >
          <h2 id="setup-title" className="text-h3 font-semibold">
            Set up Nudgely
          </h2>
          <p className="mt-1 text-fg-muted">Most brands finish in about 15 minutes.</p>
          <ol className="mt-4 space-y-2">
            {STEPS.map((step) => (
              <li key={step} className="flex min-h-11 items-center gap-3 rounded-md bg-bg px-3">
                <Circle aria-hidden className="size-5 text-fg-subtle" />
                <span>{step}</span>
                <span className="ml-auto text-xs text-fg-subtle">Not started</span>
              </li>
            ))}
          </ol>
        </section>
      </main>
    </>
  );
}
