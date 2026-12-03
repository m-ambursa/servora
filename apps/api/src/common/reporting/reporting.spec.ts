import { describe, expect, it } from 'vitest';
import { csvCell, toCsv } from './csv.js';
import { lagosMonthStart, lagosRange, lagosToday } from './date-range.js';

describe('CSV', () => {
  it('quotes separators and neutralises formulas', () => {
    expect(csvCell('Ada, Obi')).toBe('"Ada, Obi"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('-500')).toBe('-500');
    expect(csvCell(12_345n)).toBe('12345');
    expect(csvCell(null)).toBe('');
  });

  it('writes a BOM, a header and CRLF rows', () => {
    expect(toCsv(['a', 'b'], [[1, 'x']])).toBe('﻿a,b\r\n1,x\r\n');
  });
});

describe('Lagos date ranges', () => {
  const now = new Date('2027-03-31T23:30:00Z'); // 00:30 on 1 April in Lagos

  it('uses Lagos calendar days', () => {
    expect(lagosToday(now)).toBe('2027-04-01');
    expect(lagosMonthStart(now).toISOString()).toBe('2027-03-31T23:00:00.000Z');
    const r = lagosRange('2027-03-01', '2027-03-31', { now });
    expect(r.gte.toISOString()).toBe('2027-02-28T23:00:00.000Z');
    expect(r.lt.toISOString()).toBe('2027-03-31T23:00:00.000Z');
  });

  it('defaults to the last 30 days and refuses bad or huge ranges', () => {
    const r = lagosRange(undefined, undefined, { now });
    expect([r.from, r.to]).toEqual(['2027-03-03', '2027-04-01']);
    expect(() => lagosRange('2027-03-02', '2027-03-01', { now })).toThrow();
    expect(() => lagosRange('2025-01-01', '2027-03-01', { now })).toThrow();
  });
});
