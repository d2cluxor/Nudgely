import { describe, expect, it } from 'vitest';
import type { ContactDataExport } from '@nudgely/db';
import { dataExportHtml } from './data-export-html';

const base: ContactDataExport = {
  exportedAt: '2026-12-18T06:30:00.000Z',
  business: 'Chai & Co',
  contact: {
    id: 'c1',
    firstName: 'Asha',
    lastName: null,
    phone: '+919876543210',
    email: null,
    city: null,
    countryCode: 'IN',
    language: null,
    tags: [],
    otherDetails: { favourite_blend: 'Masala' },
    addedOn: '2026-11-20T00:00:00.000Z',
    addedFrom: 'manual',
    customerGroup: null,
    totalOrders: 1,
    totalSpent: '1299.00',
  },
  identities: [],
  consents: [],
  consentHistory: [
    {
      at: '2026-11-20T00:00:00.000Z',
      channel: 'whatsapp',
      purpose: 'marketing',
      action: 'grant',
      source: 'import',
      noticeVersion: '1',
      noticeText: 'Offers on WhatsApp. Reply STOP any time.',
    },
  ],
  messages: [],
  replies: [{ at: '2026-12-01T00:00:00.000Z', type: 'text', text: '<script>alert(1)</script>' }],
  orders: [],
  checkouts: [],
  journeys: [],
  segments: [],
  sources: ['Added by the business’s team'],
  sharedWith: ['Nudgely'],
  counts: {},
};

describe('dataExportHtml', () => {
  it('escapes what customers and merchants typed', () => {
    const html = dataExportHtml(base);
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Your data held by Chai &amp; Co');
  });

  it('includes the notice text, other details and empty-section notes', () => {
    const html = dataExportHtml(base);
    expect(html).toContain('Offers on WhatsApp. Reply STOP any time.');
    expect(html).toContain('favourite blend');
    expect(html).toContain('No orders.');
    expect(html).toContain('₹1,299');
  });
});
