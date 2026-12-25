'use client';

import { useEffect, useState, useTransition } from 'react';
import { Check, Search, ShoppingBag, X } from 'lucide-react';

export interface PickerProduct {
  retailerId: string;
  name: string;
  priceText: string | null;
  imageUrl: string | null;
  availability: string | null;
}
export interface ProductActions {
  search: (
    q: string,
  ) => Promise<{ catalogId: string | null; products: PickerProduct[]; error?: string }>;
  send: (input: {
    retailerIds: string[];
    catalog?: boolean;
    header?: string;
    body?: string;
  }) => Promise<{
    ok?: boolean;
    error?: string;
  }>;
}

const MAX = 30;

/**
 * Inbox: pick products from the connected catalog. One product sends a product card; 2–30 send a
 * product list; none can send the whole catalog.
 */
export function ProductPicker({
  actions,
  onClose,
}: {
  actions: ProductActions;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const [data, setData] = useState<{
    catalogId: string | null;
    products: PickerProduct[];
    error?: string;
  } | null>(null);
  const [chosen, setChosen] = useState<PickerProduct[]>([]);
  const [header, setHeader] = useState('');
  const [body, setBody] = useState('');
  const [msg, setMsg] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [pending, start] = useTransition();

  useEffect(() => {
    let live = true;
    const t = setTimeout(
      async () => {
        const r = await actions.search(q);
        if (live) setData(r);
      },
      q ? 250 : 0,
    );
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, actions]);

  const toggle = (p: PickerProduct) =>
    setChosen((c) =>
      c.some((x) => x.retailerId === p.retailerId)
        ? c.filter((x) => x.retailerId !== p.retailerId)
        : c.length >= MAX
          ? c
          : [...c, p],
    );
  const send = (catalog: boolean) =>
    start(async () => {
      setMsg(null);
      const r = await actions.send({
        retailerIds: catalog ? [] : chosen.map((p) => p.retailerId),
        ...(catalog ? { catalog: true } : {}),
        ...(header.trim() ? { header: header.trim() } : {}),
        ...(body.trim() ? { body: body.trim() } : {}),
      });
      if (r.error) setMsg({ tone: 'error', text: r.error });
      else {
        setMsg({ tone: 'ok', text: 'Queued. It arrives within about a minute.' });
        setChosen([]);
        setBody('');
        setHeader('');
      }
    });

  return (
    <div
      className="mb-2 rounded-lg border border-border bg-bg shadow-md"
      data-testid="product-picker"
    >
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <ShoppingBag aria-hidden className="size-4 text-primary" />
        <p className="flex-1 text-sm font-semibold">Send products</p>
        <button
          type="button"
          aria-label="Close products"
          onClick={onClose}
          className="grid size-8 place-items-center rounded-full text-fg-muted hover:bg-surface-2"
        >
          <X aria-hidden className="size-4" />
        </button>
      </div>
      {data && !data.catalogId ? (
        <p className="p-3 text-sm text-fg-muted">
          {data.error ??
            'No catalog is connected to this number. Connect one in Settings → Channels → Product catalog.'}
        </p>
      ) : (
        <div className="p-3">
          <label className="relative block">
            <span className="sr-only">Search products</span>
            <Search
              aria-hidden
              className="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-fg-subtle"
            />
            <input
              type="search"
              value={q}
              placeholder="Search by name or SKU"
              onChange={(e) => setQ(e.currentTarget.value)}
              className="min-h-10 w-full rounded-md border border-border-input bg-bg pl-8 pr-3 text-sm"
            />
          </label>
          <ul
            className="mt-2 max-h-56 divide-y divide-border overflow-y-auto"
            aria-label="Products"
          >
            {(data?.products ?? []).map((p) => {
              const on = chosen.some((x) => x.retailerId === p.retailerId);
              return (
                <li key={p.retailerId}>
                  <button
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggle(p)}
                    className={`flex w-full items-center gap-3 px-2 py-2 text-left hover:bg-surface-2 ${on ? 'bg-wa-selected' : ''}`}
                  >
                    {p.imageUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={p.imageUrl}
                        alt=""
                        className="size-10 rounded object-cover"
                        referrerPolicy="no-referrer"
                      />
                    ) : (
                      <span className="grid size-10 place-items-center rounded bg-surface-2 text-fg-subtle">
                        <ShoppingBag aria-hidden className="size-4" />
                      </span>
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{p.name}</span>
                      <span className="block text-xs text-fg-muted">
                        {p.priceText ?? '—'} · {p.retailerId}
                        {p.availability && p.availability !== 'in stock'
                          ? ` · ${p.availability}`
                          : ''}
                      </span>
                    </span>
                    <span
                      aria-hidden
                      className={`grid size-5 place-items-center rounded border ${on ? 'border-wa-accent bg-wa-accent text-white' : 'border-border-input'}`}
                    >
                      {on ? <Check className="size-3.5" /> : null}
                    </span>
                  </button>
                </li>
              );
            })}
            {data && !data.products.length ? (
              <li className="px-2 py-3 text-sm text-fg-muted">No products match.</li>
            ) : null}
            {!data ? <li className="px-2 py-3 text-sm text-fg-muted">Loading…</li> : null}
          </ul>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {chosen.length > 1 ? (
              <input
                aria-label="List heading"
                value={header}
                maxLength={60}
                placeholder="Heading, e.g. Winter picks"
                onChange={(e) => setHeader(e.currentTarget.value)}
                className="min-h-10 rounded-md border border-border-input bg-bg px-3 text-sm"
              />
            ) : null}
            <input
              aria-label="Message with the products"
              value={body}
              maxLength={1024}
              placeholder={
                chosen.length ? 'Add a message (optional)' : 'Message with the catalog (optional)'
              }
              onChange={(e) => setBody(e.currentTarget.value)}
              className={`min-h-10 rounded-md border border-border-input bg-bg px-3 text-sm ${chosen.length > 1 ? '' : 'sm:col-span-2'}`}
            />
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={pending || !chosen.length}
              onClick={() => send(false)}
              className="inline-flex min-h-10 items-center rounded-md bg-wa-accent px-4 text-sm font-semibold text-white disabled:opacity-50"
            >
              {chosen.length === 1
                ? 'Send product'
                : chosen.length > 1
                  ? `Send ${chosen.length} products`
                  : 'Pick products'}
            </button>
            <button
              type="button"
              disabled={pending}
              onClick={() => send(true)}
              className="inline-flex min-h-10 items-center rounded-md border border-border-input px-3 text-sm font-medium hover:bg-surface-2 disabled:opacity-50"
            >
              Send whole catalog
            </button>
            <span className="text-xs text-fg-subtle">Up to {MAX} products in one message.</span>
          </div>
          {msg ? (
            <p
              role={msg.tone === 'error' ? 'alert' : 'status'}
              className={`mt-2 text-xs ${msg.tone === 'error' ? 'text-danger' : 'text-success'}`}
            >
              {msg.text}
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}
