import Link from 'next/link';

export default function LegalLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-dvh bg-surface">
      <header className="border-b border-border bg-bg">
        <div className="mx-auto flex max-w-3xl items-center gap-4 px-4 py-3">
          <Link href="/" className="font-semibold text-primary">
            Nudgely
          </Link>
          <nav className="ml-auto flex flex-wrap justify-end gap-x-4 gap-y-1 text-sm text-fg-muted">
            <Link href="/developers" className="hover:text-fg">
              Developers
            </Link>
            <Link href="/privacy" className="hover:text-fg">
              Privacy
            </Link>
            <Link href="/terms" className="hover:text-fg">
              Terms
            </Link>
            <Link href="/refund-policy" className="hover:text-fg">
              Refunds
            </Link>
            <Link href="/security" className="hover:text-fg">
              Security
            </Link>
            <Link href="/billing-policy" className="hover:text-fg">
              Billing policy
            </Link>
            <Link href="/status" className="hover:text-fg">
              Status
            </Link>
          </nav>
        </div>
      </header>
      <main className="legal mx-auto max-w-3xl space-y-4 px-4 py-8 leading-relaxed [&_h1]:text-h1 [&_h1]:font-semibold [&_h2]:pt-4 [&_h2]:text-h3 [&_h2]:font-semibold [&_li]:ml-5 [&_li]:list-disc [&_p]:text-fg">
        {children}
      </main>
    </div>
  );
}
