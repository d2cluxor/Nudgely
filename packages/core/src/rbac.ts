import type { ApiScope } from './api-scopes';
import type { WorkspaceRole } from './tenancy';

/**
 * Workspace permission matrix — PRD (doc 02) §2.2, enforced server-side on every UI action and
 * API call (FR-RBAC-001). UI hiding is cosmetic only.
 *
 * Roles follow the database enum `workspace_role`. The PRD also lists a `billing` role (free seat,
 * plan/invoices/wallet only) that the enum does not have yet — open owner decision, see README.
 * PRD `support_agent` = enum `support`.
 */
export const PERMISSIONS = [
  'workspace.settings.read',
  'workspace.settings.edit',
  'workspace.delete',
  'workspace.transfer',
  'members.manage',
  'stores.read',
  'stores.manage',
  'channels.read',
  'channels.manage',
  'credentials.manage',
  'contacts.read',
  'contacts.read_pii',
  'contacts.import',
  'contacts.export_pii',
  'consents.read',
  'consents.opt_out',
  'consents.opt_in',
  'suppression.read',
  'suppression.add',
  'suppression.manage',
  'erasure.create',
  'erasure.execute',
  'segments.read',
  'segments.write',
  'templates.read',
  'templates.write',
  'campaigns.read',
  'campaigns.write',
  'campaigns.send',
  'journeys.read',
  'journeys.write',
  'journeys.publish',
  'playbooks.install',
  'cod.read',
  'cod.act',
  'timeline.read',
  'inbox.reply',
  'ai.manage',
  'analytics.read',
  'analytics.export',
  /** H4: connect and change warehouse exports (BigQuery, S3). Owner, admin, developer. */
  'data_export.manage',
  'api_keys.manage',
  'webhooks.manage',
  'webhook_deliveries.manage',
  'subscription.read',
  'subscription.manage',
  'invoices.read',
  'wallet.read',
  'wallet.topup',
  'charges.read',
  'audit.read',
  'audit.read_developer',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const OWNER_ONLY: Permission[] = ['workspace.delete', 'workspace.transfer'];
const ADMIN_READ_ONLY_BILLING: Permission[] = ['subscription.manage', 'wallet.topup'];

const BUILD: Permission[] = [
  'segments.read',
  'segments.write',
  'templates.read',
  'templates.write',
  'campaigns.read',
  'campaigns.write',
  'campaigns.send',
  'journeys.read',
  'journeys.write',
  'journeys.publish',
  'playbooks.install',
];

const MATRIX: Record<WorkspaceRole, ReadonlySet<Permission>> = {
  owner: new Set(PERMISSIONS),
  admin: new Set(
    PERMISSIONS.filter((p) => !OWNER_ONLY.includes(p) && !ADMIN_READ_ONLY_BILLING.includes(p)),
  ),
  marketer: new Set<Permission>([
    'workspace.settings.read',
    'stores.read',
    'channels.read',
    'contacts.read',
    'contacts.read_pii',
    'contacts.import',
    'consents.read',
    'suppression.read',
    ...BUILD,
    'cod.read',
    'cod.act',
    'timeline.read',
    'inbox.reply',
    'ai.manage',
    'analytics.read',
    'analytics.export',
    'charges.read',
  ]),
  support: new Set<Permission>([
    'workspace.settings.read',
    'stores.read',
    'contacts.read',
    'contacts.read_pii',
    'consents.read',
    'consents.opt_out',
    'suppression.add',
    'erasure.create',
    'segments.read',
    'templates.read',
    'journeys.read',
    'cod.read',
    'cod.act',
    'timeline.read',
    'inbox.reply',
    'ai.manage',
    'analytics.read',
  ]),
  analyst: new Set<Permission>([
    'workspace.settings.read',
    'stores.read',
    'contacts.read',
    'consents.read',
    'suppression.read', // masked: no contacts.read_pii
    'segments.read',
    'templates.read',
    'campaigns.read',
    'journeys.read',
    'cod.read',
    'analytics.read',
    'analytics.export',
    'charges.read',
  ]),
  developer: new Set<Permission>([
    'workspace.settings.read',
    'stores.read',
    'channels.read',
    'contacts.read', // masked
    'segments.read',
    'templates.read',
    'campaigns.read',
    'journeys.read',
    'analytics.read',
    'analytics.export',
    'data_export.manage',
    'api_keys.manage',
    'webhooks.manage',
    'webhook_deliveries.manage',
    'audit.read_developer',
  ]),
};

export function can(role: WorkspaceRole, permission: Permission): boolean {
  return MATRIX[role].has(permission);
}

export function permissionsOf(role: WorkspaceRole): Permission[] {
  return PERMISSIONS.filter((p) => MATRIX[role].has(p));
}

export class ForbiddenError extends Error {
  constructor(
    public readonly role: WorkspaceRole,
    public readonly permission: Permission,
  ) {
    super(`role ${role} lacks ${permission}`);
    this.name = 'ForbiddenError';
  }
}

export function assertCan(role: WorkspaceRole, permission: Permission): void {
  if (!can(role, permission)) throw new ForbiddenError(role, permission);
}

/** Permission a user must hold to put each scope on an API key (FR-RBAC-007). */
export const SCOPE_REQUIRES: Record<ApiScope, Permission> = {
  'contacts:read': 'contacts.read_pii', // the API returns unmasked phone/email
  'contacts:write': 'contacts.import',
  'consents:read': 'consents.read',
  'consents:write': 'consents.opt_in',
  'orders:read': 'cod.read',
  'products:read': 'stores.read',
  'messages:read': 'timeline.read',
  'messages:send': 'campaigns.send',
  'templates:read': 'templates.read',
  'templates:write': 'templates.write',
  'campaigns:read': 'campaigns.read',
  'campaigns:write': 'campaigns.write',
  'campaigns:send': 'campaigns.send',
  'journeys:read': 'journeys.read',
  'journeys:write': 'journeys.write',
  'journeys:publish': 'journeys.publish',
  'segments:read': 'segments.read',
  'segments:write': 'segments.write',
  'events:write': 'contacts.import',
  'analytics:read': 'analytics.read',
  'webhooks:read': 'webhooks.manage',
  'webhooks:write': 'webhooks.manage',
};

/** Scopes this role may not put on a key. Empty array = allowed. Needs api_keys.manage first. */
export function scopesBeyondRole(role: WorkspaceRole, scopes: readonly ApiScope[]): ApiScope[] {
  return scopes.filter((s) => !can(role, SCOPE_REQUIRES[s]));
}

/** FR-RBAC-005: last 4 digits of a phone. */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.length <= 4 ? '••••' : `•••• ${digits.slice(-4)}`;
}

/** FR-RBAC-005: first character + domain of an email. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '•••';
  return `${email[0]}•••${email.slice(at)}`;
}
