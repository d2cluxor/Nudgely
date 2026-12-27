/** Pages Shopify admin shows inside its own frame: no Nudgely navigation, Shopify-like width. */
export default function EmbeddedLayout({ children }: { children: React.ReactNode }) {
  return <main className="mx-auto min-h-dvh max-w-4xl bg-surface p-4 lg:p-6">{children}</main>;
}
