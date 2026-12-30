import { describe, expect, it } from 'vitest';
import { API_SCOPES } from './api-scopes';
import {
  MCP_TOOLS,
  maskEmailAddress,
  maskName,
  maskPhoneE164,
  mcpActorLabel,
  mcpMissingScopes,
  mcpToolsFor,
  redactContactDetails,
} from './mcp';

describe('MCP catalog', () => {
  it('has unique, snake_case tools whose scopes exist; none destructive; no send tool', () => {
    const names = MCP_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of MCP_TOOLS) {
      expect(t.name).toMatch(/^[a-z_]+$/);
      for (const s of t.scopes) expect(API_SCOPES).toContain(s);
      expect(t.destructive).toBe(false);
      if (t.readOnly) expect(t.idempotent).toBe(true);
    }
    expect(names.some((n) => /send|schedule/.test(n))).toBe(false);
    expect(MCP_TOOLS.find((t) => t.name === 'submit_campaign_for_approval')!.scopes).toEqual([
      'campaigns:write',
    ]);
  });
  it('filters by scope', () => {
    expect(mcpToolsFor([]).length).toBe(0);
    expect(mcpToolsFor(['messages:read']).map((t) => t.name)).toEqual([
      'inbox_recent_conversations',
    ]);
    expect(mcpMissingScopes(['contacts:read'], MCP_TOOLS[0]!)).toEqual([]);
  });
});

describe('masking', () => {
  it('masks names, numbers and emails', () => {
    expect(maskName('asha  rao')).toBe('A. R.');
    expect(maskName('')).toBeNull();
    expect(maskPhoneE164('+919812345678')).toBe('+91•••••5678');
    expect(maskEmailAddress('asha@example.com')).toBe('a•••@example.com');
  });
  it('removes contact details from free text but keeps order numbers and prices', () => {
    expect(
      redactContactDetails('Call me on +91 98123 45678 or mail a.b@x.in about #1042 (₹499)'),
    ).toBe('Call me on [number] or mail [email] about #1042 (₹499)');
  });
  it('labels audit rows', () => {
    expect(mcpActorLabel('pk_live_ab12cd34')).toBe('API key pk_live_ab12cd34 via MCP');
  });
});
