import { describe, expect, it } from 'vitest';
import {
  DpdpError,
  breachBoardTemplate,
  breachCustomerTemplate,
  breachNoticeDraft,
  canMoveRights,
  cleanConsentExpiry,
  consentRegisterCsvHeader,
  consentRegisterCsvLine,
  consentSourceKind,
  dpdpEmail,
  liveConsentState,
  parseConsentArtefact,
  rightsDaysLeft,
  rightsDueAt,
  rightsOverdue,
} from './dpdp';

const now = new Date('2026-12-27T10:00:00Z');

describe('consent register', () => {
  it('treats granted consent past its expiry as expired; withdrawal always wins', () => {
    expect(liveConsentState('granted', null, now)).toBe('granted');
    expect(liveConsentState('granted', '2026-12-28T00:00:00Z', now)).toBe('granted');
    expect(liveConsentState('granted', '2026-12-27T10:00:00Z', now)).toBe('expired');
    expect(liveConsentState('withdrawn', '2027-01-01T00:00:00Z', now)).toBe('withdrawn');
    expect(liveConsentState(null, null, now)).toBe('unknown');
  });

  it('maps stored sources to register source kinds', () => {
    expect(consentSourceKind('checkout_checkbox')).toBe('checkout');
    expect(consentSourceKind('optin_widget')).toBe('form');
    expect(consentSourceKind('keyword_reply')).toBe('keyword');
    expect(consentSourceKind('import')).toBe('import');
    expect(consentSourceKind('api')).toBe('api');
    expect(consentSourceKind('consent_manager')).toBe('consent_manager');
    expect(consentSourceKind('consent_expired')).toBe('expiry');
    expect(consentSourceKind('manual_by_member')).toBe('manual');
    expect(consentSourceKind('order_derived')).toBe('order');
    expect(consentSourceKind('')).toBe('other');
  });

  it('validates per-channel expiry: empty or 0 means none', () => {
    expect(cleanConsentExpiry({ sms: '180', voice: 90, whatsapp: '', email: 0 })).toEqual({
      sms: 180,
      voice: 90,
    });
    expect(() => cleanConsentExpiry({ sms: '1.5' })).toThrow(DpdpError);
    expect(() => cleanConsentExpiry({ rcs: 99999 })).toThrow(/RCS/);
  });

  it('writes CSV lines with formula guards and marks expiries', () => {
    expect(consentRegisterCsvHeader()).toMatch(/^Time \(UTC\),Contact ID/);
    const line = consentRegisterCsvLine({
      occurredAt: now,
      contactId: 'c1',
      phone: '+919800000000',
      email: null,
      channel: 'sms',
      purpose: 'marketing',
      action: 'withdraw',
      source: 'consent_expired',
      noticeVersion: '2',
      noticeText: '=HYPERLINK("x")',
      expiresAt: null,
      actor: 'system',
    });
    expect(line).toContain(',expire,expiry,consent_expired,');
    expect(line).toContain(`"'=HYPERLINK(""x"")"`);
    expect(line).toContain("'+919800000000");
  });
});

describe('consent manager artefacts', () => {
  const base = {
    artefact_id: 'A-1',
    status: 'granted',
    principal: { type: 'phone', value: '98765 43210' },
    purposes: ['promotional', 'order_updates'],
    issued_at: '2026-12-27T09:00:00Z',
  };
  it('parses and normalises a valid artefact', () => {
    const a = parseConsentArtefact(base, now);
    expect(a.principal).toEqual({ type: 'phone', value: '+919876543210', sha256: null });
    expect(a.purposes).toEqual(['marketing', 'transactional']);
    expect(a.channels).toBeNull();
    const h = parseConsentArtefact(
      {
        ...base,
        principal: { type: 'email', sha256: 'A'.repeat(64) },
        channels: ['sms', 'voice'],
        expires_at: '2027-06-01T00:00:00Z',
      },
      now,
    );
    expect(h.principal).toEqual({ type: 'email', value: null, sha256: 'a'.repeat(64) });
    expect(h.channels).toEqual(['sms', 'voice']);
    expect(h.expiresAt?.toISOString()).toBe('2027-06-01T00:00:00.000Z');
  });
  it('refuses bad artefacts', () => {
    for (const bad of [
      null,
      { ...base, artefact_id: '' },
      { ...base, status: 'pending' },
      { ...base, principal: { type: 'phone' } },
      { ...base, principal: { type: 'phone', value: '12' } },
      { ...base, purposes: ['astrology'] },
      { ...base, channels: ['fax'] },
      { ...base, issued_at: 'yesterday' },
      { ...base, issued_at: '2027-12-27T00:00:00Z' },
      { ...base, expires_at: '2026-01-01T00:00:00Z' },
    ])
      expect(() => parseConsentArtefact(bad, now)).toThrow(DpdpError);
  });
});

describe('rights requests', () => {
  it('computes due dates and overdue, within 1 to 90 days', () => {
    const due = rightsDueAt(now, 30);
    expect(due.toISOString()).toBe('2027-01-26T10:00:00.000Z');
    expect(() => rightsDueAt(now, 91)).toThrow(DpdpError);
    expect(rightsOverdue('in_progress', new Date('2026-12-26T00:00:00Z'), now)).toBe(true);
    expect(rightsOverdue('completed', new Date('2026-12-26T00:00:00Z'), now)).toBe(false);
    expect(rightsDaysLeft(due, now)).toBe(30);
  });
  it('allows only forward moves; closed requests stay closed', () => {
    expect(canMoveRights('new', 'in_progress')).toBe(true);
    expect(canMoveRights('waiting_on_customer', 'in_progress')).toBe(true);
    expect(canMoveRights('completed', 'in_progress')).toBe(false);
    expect(canMoveRights('rejected', 'completed')).toBe(false);
  });
});

describe('breach notices', () => {
  const incident = {
    ref: 'INC-2026-004',
    detectedAt: '2026-12-27T04:30:00Z',
    summary: 'A support laptop was stolen.',
    actions: null,
  };
  it('drafts a notice per brand with the brand name and defaults', () => {
    const d = breachNoticeDraft({
      incident,
      brandName: 'Chai Co',
      dataAffected: null,
      contactEmail: 'security@nudgely.in',
    });
    expect(d.whatHappened).toContain('INC-2026-004');
    expect(d.whatHappened).toContain('Chai Co');
    expect(d.whatHappened).toContain('10:00 am');
    expect(d.dataAffected).toContain('Chai Co');
    expect(d.contact).toBe('Nudgely security team: security@nudgely.in');
    const d2 = breachNoticeDraft({
      incident: { ...incident, actions: 'Wiped the laptop remotely.' },
      brandName: 'B',
      dataAffected: '12 phone numbers',
      contactEmail: 'x@y.in',
    });
    expect(d2).toMatchObject({
      dataAffected: '12 phone numbers',
      stepsTaken: 'Wiped the laptop remotely.',
    });
  });
  it('builds the customer and Board templates for the brand', () => {
    const n = {
      ...breachNoticeDraft({
        incident,
        brandName: 'Chai Co',
        dataAffected: null,
        contactEmail: 's@n.in',
      }),
      incidentRef: incident.ref,
      detectedAt: incident.detectedAt,
      sentAt: '2026-12-27T06:00:00Z',
    };
    expect(breachCustomerTemplate(n, { name: 'Chai Co', contact: null })).toContain(
      '[your grievance officer',
    );
    const board = breachBoardTemplate(n, { name: 'Chai Co', contact: 'Priya, dpo@chai.in' });
    expect(board).toContain('72 hours');
    expect(board).toContain('Priya, dpo@chai.in');
    expect(board).toContain('INC-2026-004');
  });
});

describe('emails', () => {
  it('escapes HTML and links to the right places', () => {
    const m = dpdpEmail(
      'breach_notice',
      'o@b.in',
      {
        brandName: '<Chai>',
        brandSlug: 'chai',
        incidentRef: 'INC-1',
        whatHappened: 'x',
        dataAffected: 'y',
        stepsTaken: 'z',
        contact: 'c',
      },
      'https://app.test',
    );
    expect(m.subject).toContain('INC-1');
    expect(m.html).toContain('&lt;Chai&gt;');
    expect(m.html).not.toContain('<Chai>');
    expect(m.text).toContain('https://app.test/w/chai/settings/privacy');
    const v = dpdpEmail(
      'rights_verify',
      'p@x.in',
      { brandName: 'Chai', kind: 'erasure', link: 'https://app.test/privacy-request/verify/abc' },
      'https://app.test',
    );
    expect(v.text).toContain('Delete my data');
    expect(v.text).toContain('https://app.test/privacy-request/verify/abc');
    const s = dpdpEmail(
      'subprocessor_notice',
      'o@b.in',
      { name: 'Acme', change: 'added', summary: 's', effectiveAt: '2027-02-01T00:00:00Z' },
      'https://app.test',
    );
    expect(s.text).toContain('/legal/sub-processors');
    expect(s.text).toContain('object');
    expect(
      dpdpEmail(
        'dpa_new_version',
        'o@b.in',
        { version: '2027-02-01', effectiveAt: '2027-02-01T00:00:00Z', summary: 'x' },
        'https://a',
      ).subject,
    ).toContain('Action needed');
  });
});
