'use client';

import { useParams } from 'next/navigation';
import { NotFoundView } from '@/components/error-view';

export default function BrandNotFound() {
  const { slug } = useParams<{ slug: string }>();
  return (
    <NotFoundView
      homeHref={slug ? `/w/${encodeURIComponent(slug)}` : '/workspaces'}
      homeLabel="Go to Home"
    />
  );
}
