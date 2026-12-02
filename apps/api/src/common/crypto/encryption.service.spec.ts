import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AppConfig } from '../config/app-config.js';
import type { Env } from '../config/env.schema.js';
import { EncryptionService } from './encryption.service.js';

function service(key = randomBytes(32).toString('base64')) {
  return new EncryptionService(
    new AppConfig({
      ENCRYPTION_KEY: key,
      ENCRYPTION_KEY_ID: 'v1',
      HMAC_KEY: randomBytes(32).toString('base64'),
    } as Env),
  );
}

describe('EncryptionService', () => {
  it('round-trips and produces distinct ciphertexts for equal plaintexts', () => {
    const svc = service();
    const a = svc.encrypt('12345678901');
    const b = svc.encrypt('12345678901');
    expect(a).not.toBe(b);
    expect(a).not.toContain('12345678901');
    expect(svc.decrypt(a)).toBe('12345678901');
  });

  it('rejects tampered ciphertext', () => {
    const svc = service();
    const parts = svc.encrypt('secret').split('.');
    parts[4] = Buffer.from('tampered').toString('base64url');
    expect(() => svc.decrypt(parts.join('.'))).toThrow();
  });

  it('binds ciphertext to associated data', () => {
    const svc = service();
    const ct = svc.encrypt('secret', 'user-1');
    expect(svc.decrypt(ct, 'user-1')).toBe('secret');
    expect(() => svc.decrypt(ct, 'user-2')).toThrow();
  });

  it('cannot decrypt with a different key', () => {
    const ct = service().encrypt('secret');
    expect(() => service().decrypt(ct)).toThrow();
  });
});
