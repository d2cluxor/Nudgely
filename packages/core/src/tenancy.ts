/** Mirrors enums in db/migrations/001_extensions_and_tenancy.sql. Keep in sync (checked by tests). */
export const WORKSPACE_ROLES = [
  'owner',
  'admin',
  'marketer',
  'analyst',
  'support',
  'developer',
] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export const ACTOR_TYPES = [
  'user',
  'api_key',
  'system',
  'platform_admin',
  'ingress',
  'contact',
] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

export const WORKSPACE_STATUSES = [
  'trialing',
  'active',
  'past_due',
  'suspended',
  'closed',
] as const;
export type WorkspaceStatus = (typeof WORKSPACE_STATUSES)[number];

export const BILLING_CHANNELS = ['direct', 'shopify'] as const;
export type BillingChannel = (typeof BILLING_CHANNELS)[number];
