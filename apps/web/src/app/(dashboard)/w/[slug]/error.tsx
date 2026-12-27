'use client';

import { useParams } from 'next/navigation';
import { ErrorView } from '@/components/error-view';

/** Inside a brand: the sidebar stays, so only the page area shows the error. */
export default function BrandError({ error, retry }: { error: unknown; retry: () => void }) {
  const { slug } = useParams<{ slug: string }>();
  return (
    <ErrorView
      error={error}
      retry={retry}
      homeHref={slug ? `/w/${encodeURIComponent(slug)}` : '/workspaces'}
      homeLabel="Go to Home"
    />
  );
}
