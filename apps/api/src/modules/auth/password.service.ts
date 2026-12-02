import { Injectable } from '@nestjs/common';
import * as argon2 from 'argon2';
import { AppError } from '../../common/errors/app-error.js';
import { isCommonPassword } from './common-passwords.js';

// OWASP-recommended Argon2id baseline: m=19 MiB, t=2, p=1.
const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

@Injectable()
export class PasswordService {
  /** Hash of a random string, used to equalise timing when the user does not exist. */
  private dummyHash: Promise<string> | undefined;

  hash(password: string): Promise<string> {
    return argon2.hash(password, ARGON2_OPTIONS);
  }

  async verify(hash: string | null | undefined, password: string): Promise<boolean> {
    if (!hash) {
      this.dummyHash ??= argon2.hash('servora-timing-equaliser', ARGON2_OPTIONS);
      await argon2.verify(await this.dummyHash, password).catch(() => false);
      return false;
    }
    return argon2.verify(hash, password).catch(() => false);
  }

  needsRehash(hash: string): boolean {
    return argon2.needsRehash(hash, ARGON2_OPTIONS);
  }

  /** Policy checks beyond length (length is validated by the request schema). */
  assertAcceptable(
    password: string,
    context: { phone?: string | null; email?: string | null } = {},
  ): void {
    if (isCommonPassword(password)) {
      throw AppError.validation([
        { path: 'password', message: 'This password is too common. Choose another.' },
      ]);
    }
    const lower = password.toLowerCase();
    const phoneDigits = context.phone?.replace(/\D/g, '').slice(-10);
    const emailLocal = context.email?.split('@')[0]?.toLowerCase();
    if (
      (phoneDigits && lower.includes(phoneDigits)) ||
      (emailLocal && emailLocal.length >= 4 && lower.includes(emailLocal))
    ) {
      throw AppError.validation([
        { path: 'password', message: 'Password must not contain your phone number or email.' },
      ]);
    }
  }
}
