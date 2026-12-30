import { describe, expect, it } from 'vitest';
import {
  CONSENT_TICKET_TTL_MS,
  consentKey,
  signConsentTicket,
  verifyConsentTicket,
} from './oauth-consent';

const key = consentKey('a-test-secret-that-is-long-enough');
const USER = '0190a000-0000-7000-8000-0000000000aa';
const t = {
  userId: USER,
  clientId: 'https://claude.ai/oauth/client.json',
  redirectUri: 'https://claude.ai/api/mcp/auth_callback',
  scopes: ['segments:read', 'offline_access'],
  codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  resource: 'https://app.example.com/mcp',
  state: 'xyz',
};

describe('consent tickets (CSRF and tamper guard for /oauth/authorize)', () => {
  it('round-trips for the same user within 10 minutes', () => {
    const now = Date.now();
    const tok = signConsentTicket(key, t, now);
    expect(verifyConsentTicket(key, tok, USER, now + 1000)).toMatchObject(t);
    expect(verifyConsentTicket(key, tok, USER, now + CONSENT_TICKET_TTL_MS + 1)).toBeNull();
  });

  it('refuses another user, another key, edits and junk', () => {
    const tok = signConsentTicket(key, t);
    expect(verifyConsentTicket(key, tok, '0190a000-0000-7000-8000-0000000000bb')).toBeNull();
    expect(verifyConsentTicket(consentKey('another-secret-long-enough!'), tok, USER)).toBeNull();
    const [body, sig] = tok.split('.');
    const edited = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(body!, 'base64url').toString()),
        redirectUri: 'https://evil.example/cb',
      }),
    ).toString('base64url');
    expect(verifyConsentTicket(key, `${edited}.${sig}`, USER)).toBeNull();
    for (const junk of [undefined, '', 'a.b', `${tok}.x`, 42, 'x'.repeat(9000)])
      expect(verifyConsentTicket(key, junk, USER)).toBeNull();
  });

  it('needs a real secret', () => {
    expect(() => consentKey('')).toThrow();
  });
});
