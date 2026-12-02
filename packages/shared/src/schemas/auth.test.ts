import { describe, expect, it } from 'vitest';
import { registerSchema } from './auth.js';

const valid = {
  phone: '0803 123 4567',
  password: 'correct horse battery',
  firstName: 'Ada',
  lastName: 'Obi',
  acceptTerms: true,
};

describe('registerSchema', () => {
  it('normalizes phone and email', () => {
    const parsed = registerSchema.parse({ ...valid, email: ' Ada@Example.COM ' });
    expect(parsed.phone).toBe('+2348031234567');
    expect(parsed.email).toBe('ada@example.com');
  });
  it('rejects unknown keys (mass-assignment protection)', () => {
    expect(registerSchema.safeParse({ ...valid, role: 'SUPER_ADMIN' }).success).toBe(false);
  });
  it('requires terms acceptance', () => {
    expect(registerSchema.safeParse({ ...valid, acceptTerms: false }).success).toBe(false);
  });
  it('rejects invalid phone numbers', () => {
    expect(registerSchema.safeParse({ ...valid, phone: '12345' }).success).toBe(false);
  });
});
