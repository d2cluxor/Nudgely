import { describe, expect, it } from 'vitest';
import {
  formatBirthday,
  isBirthdayOn,
  localDate,
  parseBirthday,
  variantChanges,
} from './product-journeys';

describe('variantChanges', () => {
  const v = (id: string, price: number, stock: number | null, title = 'Default') => ({
    externalId: id,
    title,
    price,
    inventoryQuantity: stock,
  });
  it('finds restocks: sold out before, in stock now; unknown stock is ignored', () => {
    const r = variantChanges(
      [v('1', 100, 0), v('2', 100, null), v('3', 100, 4)],
      [v('1', 100, 6), v('2', 100, 9), v('3', 100, 8)],
    );
    expect(r.restocked.map((x) => x.variantExternalId)).toEqual(['1']);
    expect(r.priceDrops).toEqual([]);
  });
  it('finds price drops of 5% or more, biggest first; new variants are not changes', () => {
    const r = variantChanges(
      [v('1', 1000, 3), v('2', 1000, 3), v('3', 1000, 3)],
      [v('1', 960, 3), v('2', 900, 3), v('3', 500, 3), v('4', 10, 3)],
    );
    expect(r.priceDrops.map((x) => [x.variantExternalId, x.dropPercent])).toEqual([
      ['3', 50],
      ['2', 10],
    ]);
    expect(r.priceDrops[0]).toMatchObject({ oldPrice: 1000, newPrice: 500 });
  });
});

describe('birthdays', () => {
  it('parses with or without the year and rejects impossible dates', () => {
    expect(parseBirthday('1994-08-21')).toEqual({ year: 1994, month: 8, day: 21 });
    expect(parseBirthday('--08-21')).toEqual({ year: null, month: 8, day: 21 });
    expect(parseBirthday('08-21')).toEqual({ year: null, month: 8, day: 21 });
    expect(parseBirthday('2000-02-29')).not.toBeNull();
    expect(parseBirthday('1999-02-29')).toBeNull();
    expect(parseBirthday('1994-13-01')).toBeNull();
    expect(parseBirthday('21/08/1994')).toBeNull();
    expect(formatBirthday(parseBirthday('--8-1') ?? { year: null, month: 8, day: 1 })).toBe(
      '--08-01',
    );
    expect(formatBirthday({ year: 1994, month: 8, day: 1 })).toBe('1994-08-01');
  });
  it('uses the local date, and celebrates 29 February on 28 February in other years', () => {
    // 20:00 UTC on 31 Dec is already 1 Jan in India.
    expect(localDate(new Date('2026-12-31T20:00:00Z'), 'Asia/Kolkata')).toEqual({
      year: 2027,
      month: 1,
      day: 1,
    });
    expect(localDate(new Date('2026-12-31T20:00:00Z'), 'Not/AZone')).toEqual({
      year: 2027,
      month: 1,
      day: 1,
    });
    const leapling = parseBirthday('2000-02-29')!;
    expect(isBirthdayOn(leapling, { year: 2027, month: 2, day: 28 })).toBe(true);
    expect(isBirthdayOn(leapling, { year: 2028, month: 2, day: 28 })).toBe(false);
    expect(isBirthdayOn(leapling, { year: 2028, month: 2, day: 29 })).toBe(true);
    expect(isBirthdayOn(parseBirthday('--08-21')!, { year: 2027, month: 8, day: 21 })).toBe(true);
  });
});

describe('import mapping', () => {
  it('recognises birthday columns', async () => {
    const { guessMapping } = await import('./csv');
    expect(guessMapping(['Phone', 'Name', 'Date of birth']).birthday).toBe(2);
    expect(guessMapping(['mobile', 'DOB']).birthday).toBe(1);
  });
});
