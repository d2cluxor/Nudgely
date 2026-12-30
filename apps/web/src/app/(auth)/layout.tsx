import Link from 'next/link';

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="grid min-h-dvh place-items-center bg-surface px-4">
      <div className="w-full max-w-sm">
        <p className="mb-6 text-center text-h3 font-semibold text-primary">Nudgely</p>
        <div className="rounded-lg border border-border bg-bg p-6 shadow-sm">{children}</div>
        <p className="mt-4 flex justify-center gap-4 text-xs text-fg-muted">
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
        </p>
      </div>
    </main>
  );
}
