/** Mirrors app.api_scopes() in db/migrations/007_developer.sql (single source of truth; checked by tests). */
export const API_SCOPES = [
  'contacts:read',
  'contacts:write',
  'consents:read',
  'consents:write',
  'orders:read',
  'products:read',
  'messages:read',
  'messages:send',
  'templates:read',
  'templates:write',
  'campaigns:read',
  'campaigns:write',
  'journeys:read',
  'journeys:write',
  'segments:read',
  'segments:write',
  'events:write',
  'analytics:read',
  'webhooks:read',
  'webhooks:write',
] as const;
export type ApiScope = (typeof API_SCOPES)[number];

export function isApiScope(value: string): value is ApiScope {
  return (API_SCOPES as readonly string[]).includes(value);
}

export function hasScope(granted: readonly string[], required: ApiScope): boolean {
  return granted.includes(required);
}
