import { describe, expect, it } from 'vitest';
import { guessNetwork, maskPhone, normalizeNigerianPhone, toNationalFormat } from './phone.js';

describe('normalizeNigerianPhone', () => {
  it.each([
    ['08031234567', '+2348031234567'],
    ['8031234567', '+2348031234567'],
    ['2348031234567', '+2348031234567'],
    ['+2348031234567', '+2348031234567'],
    ['+234 803 123 4567', '+2348031234567'],
    ['0803-123-4567', '+2348031234567'],
    ['07012345678', '+2347012345678'],
    ['09151234567', '+2349151234567'],
  ])('normalizes %s', (input, expected) => {
    expect(normalizeNigerianPhone(input)).toBe(expected);
  });

  it.each([
    '',
    '0803123456',
    '080312345678',
    '06031234567',
    '+4478031234567',
    '0803123456a',
    '+234',
    '01234567890',
    '08231234567',
  ])('rejects %s', (input) => {
    expect(normalizeNigerianPhone(input)).toBeNull();
  });
});

describe('guessNetwork', () => {
  it.each([
    ['08031234567', 'MTN'],
    ['07025123456', 'MTN'],
    ['08021234567', 'AIRTEL'],
    ['08051234567', 'GLO'],
    ['08091234567', 'NINEMOBILE'],
    ['09161234567', 'MTN'],
  ])('%s -> %s', (input, network) => {
    expect(guessNetwork(input)).toBe(network);
  });
  it('returns null for unknown prefixes or invalid numbers', () => {
    expect(guessNetwork('07001234567')).toBeNull();
    expect(guessNetwork('123')).toBeNull();
  });
});

describe('formatting helpers', () => {
  it('converts to national format', () => {
    expect(toNationalFormat('+2348031234567')).toBe('08031234567');
  });
  it('masks numbers', () => {
    expect(maskPhone('08031234567')).toBe('+234803****567');
  });
});
