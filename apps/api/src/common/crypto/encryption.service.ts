import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { AppConfig } from '../config/app-config.js';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const FORMAT_VERSION = 'e1';

/**
 * Field-level encryption (AES-256-GCM) for sensitive values: TOTP secrets, NIN, electricity tokens.
 * Output: e1.<keyId>.<iv>.<tag>.<ciphertext> (base64url). The key id allows future key rotation.
 * Optional associated data binds a ciphertext to its owner (e.g. user id) so it cannot be swapped.
 */
@Injectable()
export class EncryptionService {
  private readonly keys: Map<string, Buffer>;
  private readonly activeKeyId: string;
  private readonly hmacKey: Buffer;

  constructor(config: AppConfig) {
    this.activeKeyId = config.get('ENCRYPTION_KEY_ID');
    this.keys = new Map([[this.activeKeyId, Buffer.from(config.get('ENCRYPTION_KEY'), 'base64')]]);
    this.hmacKey = Buffer.from(config.get('HMAC_KEY'), 'base64');
  }

  encrypt(plaintext: string, associatedData?: string): string {
    const key = this.keys.get(this.activeKeyId)!;
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, iv);
    if (associatedData) cipher.setAAD(Buffer.from(associatedData, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [FORMAT_VERSION, this.activeKeyId, iv, tag, ciphertext]
      .map((p) => (typeof p === 'string' ? p : p.toString('base64url')))
      .join('.');
  }

  decrypt(payload: string, associatedData?: string): string {
    const parts = payload.split('.');
    if (parts.length !== 5 || parts[0] !== FORMAT_VERSION)
      throw new Error('Unsupported ciphertext format');
    const [, keyId, iv, tag, ciphertext] = parts as [string, string, string, string, string];
    const key = this.keys.get(keyId);
    if (!key) throw new Error(`Unknown encryption key id: ${keyId}`);
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(iv, 'base64url'));
    if (associatedData) decipher.setAAD(Buffer.from(associatedData, 'utf8'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  }

  /** Keyed hash (HMAC-SHA256, hex) for OTP codes and blind indexes. */
  hmac(...parts: string[]): string {
    return createHmac('sha256', this.hmacKey).update(parts.join('\u001f')).digest('hex');
  }
}
