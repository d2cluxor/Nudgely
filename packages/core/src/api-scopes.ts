/** Mirrors app.api_scopes() in the latest migration that defines it (082_approvals_api.sql) (single source of truth; checked by tests). */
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
  'campaigns:send',
  'journeys:read',
  'journeys:write',
  'journeys:publish',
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
