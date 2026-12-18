import type { FeedItem } from './notification-feed';

const ago = new Intl.RelativeTimeFormat('en-IN', { numeric: 'auto' });
export function timeAgo(iso: string, now = Date.now()): string {
  const s = Math.round((new Date(iso).getTime() - now) / 1000);
  if (s > -60) return 'just now';
  if (s > -3600) return ago.format(Math.round(s / 60), 'minute');
  if (s > -86_400) return ago.format(Math.round(s / 3600), 'hour');
  return ago.format(Math.round(s / 86_400), 'day');
}
export const TONE_DOT: Record<FeedItem['tone'], string> = {
  info: 'bg-primary',
  warning: 'bg-warning',
  danger: 'bg-danger',
};
