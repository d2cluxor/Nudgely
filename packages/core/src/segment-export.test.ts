import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EXPORT_COLUMNS,
  cleanExportColumns,
  exportCsvCell,
  exportCsvHeader,
  exportCsvLine,
  exportFileName,
  exportRow,
  type ExportContact,
} from './segment-export';

const asha: ExportContact = {
  id: '0190a1b2-0000-7000-8000-000000000001',
  firstName: 'Asha',
  lastName: 'Rao',
  phone: '+919876543210',
  email: 'asha@example.com',
  city: 'Pune',
  countryCode: 'IN',
  locale: 'en',
  tags: ['vip', 'diwali'],
  source: 'shopify',
  createdAt: new Date('2026-01-01T20:00:00Z'), // 2 Jan in India
  consents: { 'whatsapp:marketing': 'granted', 'email:marketing': 'withdrawn' },
  totalOrders: 3,
  totalSpent: '4599.00',
  firstOrderAt: null,
  lastOrderAt: new Date('2026-11-30T19:00:00Z'),
  rfmSegment: 'champions',
  churnRisk: null,
  predictedValue: null,
  birthday: '--08-15',
};

describe('segment export rows', () => {
  it('builds the chosen columns in canonical order', () => {
    expect(cleanExportColumns(['email', 'phone', 'nope', 'phone'])).toEqual(['phone', 'email']);
    expect(cleanExportColumns([])).toEqual(DEFAULT_EXPORT_COLUMNS);
    const cols = cleanExportColumns([
      'name',
      'phone',
      'email',
      'tags',
      'whatsapp_marketing',
      'email_marketing',
      'sms_marketing',
      'added_on',
      'last_order_date',
      'total_spent',
    ]);
    expect(exportRow(asha, cols, { masked: false })).toEqual([
      'Asha Rao',
      '+919876543210',
      'asha@example.com',
      'vip, diwali',
      '2026-01-02',
      'granted',
      'withdrawn',
      'unknown',
      '4599.00',
      '2026-12-01',
    ]);
  });

  it('masks phones and emails for roles without contacts.export_pii', () => {
    expect(exportRow(asha, ['phone', 'email', 'name'], { masked: true })).toEqual([
      '•••• 3210',
      'a•••@example.com',
      'Asha Rao',
    ]);
  });

  it('writes a header and keeps E.164 phones readable', () => {
    expect(exportCsvHeader(['name', 'phone'])).toBe('Name,Phone (E.164)\r\n');
    expect(exportCsvLine(asha, ['phone', 'tags'], { masked: false })).toBe(
      '+919876543210,"vip, diwali"\r\n',
    );
  });

  it('guards against spreadsheet formula injection', () => {
    expect(exportCsvCell('=HYPERLINK("http://x","y")')).toBe(`"'=HYPERLINK(""http://x"",""y"")"`);
    expect(exportCsvCell('+1+2')).toBe("'+1+2");
    expect(exportCsvCell('-5')).toBe("'-5");
    expect(exportCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(exportCsvCell('\tcmd')).toBe("'\tcmd");
    expect(exportCsvCell('+919876543210')).toBe('+919876543210');
    const evil = { ...asha, firstName: '=cmd|"/c calc"!A1', lastName: null };
    expect(exportCsvLine(evil, ['name'], { masked: false })).toBe(`"'=cmd|""/c calc""!A1"\r\n`);
  });

  it('names the file after the segment and the date', () => {
    expect(exportFileName('VIP buyers (Diwali)!', new Date('2026-12-27T10:00:00Z'))).toBe(
      'vip-buyers-diwali-2026-12-27.csv',
    );
  });
});
