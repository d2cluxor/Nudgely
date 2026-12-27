'use client';

import { ErrorView } from '@/components/error-view';

export default function AdminError({ error, retry }: { error: unknown; retry: () => void }) {
  return <ErrorView error={error} retry={retry} homeHref="/admin" homeLabel="Go to the console" />;
}
