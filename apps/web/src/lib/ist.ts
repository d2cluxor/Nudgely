const IST_MS = 330 * 60_000;

/** `<input type="datetime-local">` value, read as India time, to an ISO string (or null). */
export function istLocalToIso(v: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return null;
  const d = new Date(`${v}:00+05:30`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** A date as a datetime-local value in India time. */
export function isoToIstLocal(d: Date | null): string {
  if (!d) return '';
  return new Date(d.getTime() + IST_MS).toISOString().slice(0, 16);
}
