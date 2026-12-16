export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="grid min-h-dvh place-items-center bg-surface px-4">
      <div className="w-full max-w-sm">
        <p className="mb-6 text-center text-h3 font-semibold text-primary">Nudgely</p>
        <div className="rounded-lg border border-border bg-bg p-6 shadow-sm">{children}</div>
      </div>
    </main>
  );
}
