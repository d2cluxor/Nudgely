/** Date, time and money formatting in Indian English. Pure (no React Native), unit tested. */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const toDate = (d: string | Date) => (typeof d === 'string' ? new Date(d) : d);

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Whole calendar days between two dates (local time); 1 means "yesterday". */
export function daysBetween(earlier: Date, later: Date): number {
  return Math.round((startOfDay(later) - startOfDay(earlier)) / 86_400_000);
}

/** "2:15 pm", "12:00 am". */
export function formatClock(value: string | Date): string {
  const d = toDate(value);
  const h = d.getHours();
  const m = d.getMinutes();
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m < 10 ? `0${m}` : m} ${h < 12 ? 'am' : 'pm'}`;
}

/** Chat list time: "2:15 pm" today, "Yesterday", "Mon" this week, "12 Mar", "12 Mar 2025". */
export function formatListTime(value: string | Date, now: Date = new Date()): string {
  const d = toDate(value);
  if (Number.isNaN(d.getTime())) return '';
  const days = daysBetween(d, now);
  if (days <= 0) return formatClock(d);
  if (days === 1) return 'Yesterday';
  if (days < 7) return DAYS[d.getDay()]!;
  const base = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === now.getFullYear() ? base : `${base} ${d.getFullYear()}`;
}

/** Day separator in a chat: "Today", "Yesterday", "Mon, 21 Dec", "21 Dec 2025". */
export function formatDayLabel(value: string | Date, now: Date = new Date()): string {
  const d = toDate(value);
  const days = daysBetween(d, now);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  const base = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  if (days < 7) return `${DAYS[d.getDay()]}, ${base}`;
  return d.getFullYear() === now.getFullYear() ? base : `${base} ${d.getFullYear()}`;
}

/** True when both dates fall on the same local day. */
export function sameDay(a: string | Date, b: string | Date): boolean {
  return startOfDay(toDate(a)) === startOfDay(toDate(b));
}

/** Indian digit grouping: 1234567 → "12,34,567". */
export function groupIndian(n: number): string {
  const neg = n < 0;
  const s = String(Math.round(Math.abs(n)));
  if (s.length <= 3) return (neg ? '-' : '') + s;
  const last3 = s.slice(-3);
  const rest = s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${rest},${last3}`;
}

/** "₹12,34,567". */
export const formatInr = (n: number) => `₹${groupIndian(n)}`;

/** Time left in the 24-hour reply window: "5 h left", "40 min left", or null when closed. */
export function windowLeft(endsAt: string | null, now: Date = new Date()): string | null {
  if (!endsAt) return null;
  const ms = new Date(endsAt).getTime() - now.getTime();
  if (!(ms > 0)) return null;
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${Math.max(min, 1)} min left`;
  return `${Math.floor(min / 60)} h left`;
}

/** "Priya Sharma" → "PS"; phone or nothing → "#". */
export function initials(name: string | null | undefined): string {
  const words = (name ?? '')
    .trim()
    .split(/\s+/)
    .filter((w) => /^\p{L}/u.test(w));
  if (words.length === 0) return '#';
  const first = words[0]!.charAt(0);
  const last = words.length > 1 ? words[words.length - 1]!.charAt(0) : '';
  return (first + last).toUpperCase();
}

/** Message status → tick marks shown on outgoing bubbles. */
export function statusTicks(status: string): { text: string; tone: 'grey' | 'blue' | 'red' } {
  switch (status) {
    case 'read':
      return { text: '✓✓', tone: 'blue' };
    case 'delivered':
      return { text: '✓✓', tone: 'grey' };
    case 'sent':
      return { text: '✓', tone: 'grey' };
    case 'failed':
    case 'undelivered':
    case 'error':
      return { text: '!', tone: 'red' };
    default:
      return { text: '🕓', tone: 'grey' };
  }
}
