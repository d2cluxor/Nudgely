import { describe, expect, it } from 'vitest';
import { CsvError, csvCell, guessMapping, parseCsv, splitFullName } from './csv';

describe('parseCsv', () => {
  it('reads quotes, escaped quotes, CRLF, BOM and blank lines', () => {
    const r = parseCsv(
      '﻿Name,Phone,Note\r\n"Rao, Asha",98765 43210,"said ""hi""\nthen left"\r\n\r\nBharat,,\n',
    );
    expect(r.headers).toEqual(['Name', 'Phone', 'Note']);
    expect(r.rows).toEqual([
      ['Rao, Asha', '98765 43210', 'said "hi"\nthen left'],
      ['Bharat', '', ''],
    ]);
  });

  it('detects semicolon and tab delimiters', () => {
    expect(parseCsv('a;b\n1;2').rows).toEqual([['1', '2']]);
    expect(parseCsv('a\tb\n1\t2').delimiter).toBe('\t');
  });

  it('rejects empty files, unclosed quotes and too many rows', () => {
    expect(() => parseCsv('')).toThrow(CsvError);
    expect(() => parseCsv('a,b\n"x,1')).toThrow(/never closed/);
    expect(() => parseCsv('a\n1\n2\n3', { maxRows: 2 })).toThrow(/more than 2 rows/);
    expect(parseCsv('a\n1\n2', { maxRows: 2 }).rows).toHaveLength(2);
  });
});

describe('guessMapping', () => {
  it('maps Shopify customer export headers', () => {
    const headers = [
      'Customer ID',
      'First Name',
      'Last Name',
      'Email',
      'Accepts Email Marketing',
      'Default Address Phone',
      'Phone',
      'Tags',
    ];
    expect(guessMapping(headers)).toEqual({
      shopify_customer_id: 0,
      first_name: 1,
      last_name: 2,
      email: 3,
      phone: 5,
      tags: 7,
    });
  });

  it('maps common Indian spreadsheet headers and full names', () => {
    expect(guessMapping(['Name', 'Mobile No', 'E-mail'])).toEqual({
      full_name: 0,
      phone: 1,
      email: 2,
    });
    expect(guessMapping(['WhatsApp Number', 'Customer Name'])).toEqual({ phone: 0, full_name: 1 });
  });
});

describe('helpers', () => {
  it('splits full names', () => {
    expect(splitFullName('  Asha  Devi Rao ')).toEqual({ firstName: 'Asha Devi', lastName: 'Rao' });
    expect(splitFullName('Asha')).toEqual({ firstName: 'Asha', lastName: null });
  });

  it('escapes CSV output and neutralises formulas', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell(12)).toBe('12');
    expect(csvCell(null)).toBe('');
  });
});
