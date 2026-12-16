import { describe, expect, it } from 'vitest';
import {
  API_SCOPES,
  WORKSPACE_ROLES,
  assertCan,
  can,
  maskEmail,
  maskPhone,
  permissionsOf,
  scopesBeyondRole,
} from './index';

describe('permission matrix (doc 02 §2.2)', () => {
  it('only the owner can delete the workspace or transfer ownership', () => {
    for (const role of WORKSPACE_ROLES) {
      expect(can(role, 'workspace.delete')).toBe(role === 'owner');
      expect(can(role, 'workspace.transfer')).toBe(role === 'owner');
    }
  });

  it('admin reads but does not change plan or top up the wallet', () => {
    expect(can('admin', 'subscription.read')).toBe(true);
    expect(can('admin', 'subscription.manage')).toBe(false);
    expect(can('admin', 'wallet.topup')).toBe(false);
  });

  it('only owner and admin manage members and credentials', () => {
    for (const role of WORKSPACE_ROLES) {
      const expected = role === 'owner' || role === 'admin';
      expect(can(role, 'members.manage')).toBe(expected);
      expect(can(role, 'credentials.manage')).toBe(expected);
    }
  });

  it('marketer builds and sends but has no billing, API keys or member management', () => {
    expect(can('marketer', 'campaigns.send')).toBe(true);
    expect(can('marketer', 'journeys.publish')).toBe(true);
    expect(can('marketer', 'api_keys.manage')).toBe(false);
    expect(can('marketer', 'subscription.read')).toBe(false);
    expect(can('marketer', 'contacts.export_pii')).toBe(false);
  });

  it('support cannot send marketing, can opt out and start erasure', () => {
    expect(can('support', 'campaigns.send')).toBe(false);
    expect(can('support', 'consents.opt_out')).toBe(true);
    expect(can('support', 'consents.opt_in')).toBe(false);
    expect(can('support', 'erasure.create')).toBe(true);
    expect(can('support', 'erasure.execute')).toBe(false);
  });

  it('analyst and developer see contacts masked only', () => {
    for (const role of ['analyst', 'developer'] as const) {
      expect(can(role, 'contacts.read')).toBe(true);
      expect(can(role, 'contacts.read_pii')).toBe(false);
    }
  });

  it('developer manages API keys and webhooks but cannot send or edit journeys', () => {
    expect(permissionsOf('developer')).toEqual(
      expect.arrayContaining(['api_keys.manage', 'webhooks.manage', 'webhook_deliveries.manage']),
    );
    expect(can('developer', 'campaigns.send')).toBe(false);
    expect(can('developer', 'journeys.write')).toBe(false);
    expect(can('developer', 'journeys.read')).toBe(true);
  });

  it('assertCan throws for a missing permission', () => {
    expect(() => assertCan('analyst', 'campaigns.send')).toThrow(/analyst lacks campaigns.send/);
    expect(() => assertCan('owner', 'campaigns.send')).not.toThrow();
  });
});

describe('API key scopes cannot exceed the creator (FR-RBAC-007)', () => {
  it('owner and admin may grant every scope', () => {
    expect(scopesBeyondRole('owner', API_SCOPES)).toEqual([]);
    expect(scopesBeyondRole('admin', API_SCOPES)).toEqual([]);
  });

  it('developer cannot grant PII reads or sending', () => {
    expect(scopesBeyondRole('developer', ['webhooks:write', 'journeys:read'])).toEqual([]);
    expect(scopesBeyondRole('developer', ['contacts:read', 'messages:send'])).toEqual([
      'contacts:read',
      'messages:send',
    ]);
  });
});

describe('PII masking (FR-RBAC-005)', () => {
  it('masks phones to the last 4 digits and emails to first char + domain', () => {
    expect(maskPhone('+91 98000 00001')).toBe('•••• 0001');
    expect(maskEmail('asha@example.com')).toBe('a•••@example.com');
    expect(maskEmail('nope')).toBe('•••');
  });
});
