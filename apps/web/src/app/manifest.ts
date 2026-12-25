import type { MetadataRoute } from 'next';

/** Installable app (BUILD-PLAN B10): "Add to Home Screen" opens straight into the workspaces. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'Nudgely',
    short_name: 'Nudgely',
    description: 'Your WhatsApp inbox, campaigns and journeys, on your phone.',
    start_url: '/workspaces?source=app',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#ffffff',
    theme_color: '#075e54',
    categories: ['business', 'productivity'],
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
    shortcuts: [
      {
        name: 'Inbox',
        short_name: 'Inbox',
        url: '/workspaces?go=inbox',
        icons: [{ src: '/icons/icon-192.png', sizes: '192x192' }],
      },
    ],
  };
}
