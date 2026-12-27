/** Notification tap → where the app goes. Pure, unit tested. */

const SLUG = /^[a-z0-9-]{1,64}$/;
const ID = /^[0-9a-f-]{36}$/i;

export interface NotificationTarget {
  slug: string;
  contactId: string | null;
}

/** Reads `data` from an Expo push message ({ slug, contactId, url, kind }). Null when unusable. */
export function notificationTarget(data: unknown): NotificationTarget | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  let slug = typeof d.slug === 'string' ? d.slug : '';
  let contactId = typeof d.contactId === 'string' ? d.contactId : null;
  // Fallback: older messages may only carry the web path (/w/<slug>/inbox?c=<id>).
  if (!slug && typeof d.url === 'string') {
    const m = /^\/w\/([a-z0-9-]+)\/inbox(?:\/calls)?(?:\?(?:.*&)?c=([0-9a-f-]{36}))?/.exec(d.url);
    if (m) {
      slug = m[1]!;
      contactId = contactId ?? m[2] ?? null;
    }
  }
  if (!SLUG.test(slug)) return null;
  return { slug, contactId: contactId && ID.test(contactId) ? contactId : null };
}

/** The app path for a target: the chat when there is a contact, else the inbox. */
export function routeForTarget(t: NotificationTarget): string {
  return t.contactId ? `/chat/${t.contactId}` : '/inbox';
}
