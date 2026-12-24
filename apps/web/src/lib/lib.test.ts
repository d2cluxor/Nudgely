import { describe, expect, it, vi } from 'vitest';
import { escapeHtml, inviteEmail } from './emails';
import { LogMailer, ResendMailer } from './mailer';
import { isoToIstLocal, istLocalToIso } from './ist';
import { safeNext } from './redirect';
import { trialDaysLeft } from './trial';
import { staffMfaRequired } from './mfa-policy';

describe('safeNext (no open redirects)', () => {
  it.each([
    ['/w/rao', '/w/rao'],
    [undefined, '/workspaces'],
    ['https://evil.example', '/workspaces'],
    ['//evil.example', '/workspaces'],
    ['/\\evil.example', '/workspaces'],
    [['/invite/x', '/other'], '/invite/x'],
  ])('%j → %s', (input, expected) => expect(safeNext(input as string)).toBe(expected));
});

describe('trialDaysLeft', () => {
  const now = new Date('2026-12-16T10:00:00Z');
  it('rounds up and never goes negative', () => {
    expect(trialDaysLeft(new Date('2026-12-30T10:00:00Z'), now)).toBe(14);
    expect(trialDaysLeft(new Date('2026-12-16T11:00:00Z'), now)).toBe(1);
    expect(trialDaysLeft(new Date('2026-12-01T00:00:00Z'), now)).toBe(0);
    expect(trialDaysLeft(null, now)).toBeNull();
  });
});

describe('emails', () => {
  it('escapes everything interpolated into HTML', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;',
    );
    const mail = inviteEmail({
      to: 'n@example.test',
      workspaceName: '<script>alert(1)</script>',
      inviterEmail: 'r@example.test',
      role: 'marketer',
      url: 'https://app.test/invite/abc',
    });
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('&lt;script&gt;');
    expect(mail.text).toContain('https://app.test/invite/abc');
    expect(mail.subject).toBe('Join <script>alert(1)</script> on Nudgely'); // subject is plain text
  });
});

describe('mailers', () => {
  const mail = { to: 'n@example.test', subject: 'Hi', text: 't', html: '<p>t</p>' };

  it('Resend: posts JSON with bearer auth', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"id":"1"}', { status: 200 }));
    await new ResendMailer(
      're_key',
      'Nudgely <no-reply@nudgely.test>',
      fetchImpl as unknown as typeof fetch,
    ).send(mail);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.resend.com/emails');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer re_key');
    expect(JSON.parse(init.body as string)).toMatchObject({
      to: ['n@example.test'],
      from: 'Nudgely <no-reply@nudgely.test>',
    });
  });

  it('Resend: errors carry the status but not the response body or key', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"message":"secret detail re_key"}', { status: 422 }),
    );
    const err = await new ResendMailer('re_key', 'x@y.z', fetchImpl as unknown as typeof fetch)
      .send(mail)
      .catch((e: Error) => e);
    expect(String(err)).toContain('HTTP 422');
    expect(String(err)).not.toContain('re_key');
  });

  it('LogMailer prints in development and refuses in production', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await new LogMailer(false).send(mail);
    expect(info).toHaveBeenCalled();
    await expect(new LogMailer(true).send(mail)).rejects.toThrow(/not configured/);
  });
});

describe('IST datetime-local', () => {
  it('round-trips India time', () => {
    expect(istLocalToIso('2026-12-20T10:30')).toBe('2026-12-20T05:00:00.000Z');
    expect(isoToIstLocal(new Date('2026-12-20T05:00:00Z'))).toBe('2026-12-20T10:30');
    expect(istLocalToIso('tomorrow')).toBeNull();
    expect(isoToIstLocal(null)).toBe('');
  });
});

describe('staffMfaRequired', () => {
  it('is on unless switched off outside production', () => {
    expect(staffMfaRequired({})).toBe(true);
    expect(staffMfaRequired({ PLATFORM_STAFF_2FA: 'off', NODE_ENV: 'development' })).toBe(false);
    expect(staffMfaRequired({ PLATFORM_STAFF_2FA: 'off', NODE_ENV: 'production' })).toBe(true);
    expect(
      staffMfaRequired({ PLATFORM_STAFF_2FA: 'off', NODE_ENV: 'production', APP_ENV: 'test' }),
    ).toBe(false);
  });
});
