import { z } from 'zod';
import { normalizeNigerianPhone } from '../phone.js';

export const nigerianPhoneSchema = z
  .string()
  .trim()
  .min(1, 'Phone number is required')
  .transform((value, ctx) => {
    const normalized = normalizeNigerianPhone(value);
    if (!normalized) {
      ctx.addIssue({ code: 'custom', message: 'Enter a valid Nigerian mobile number' });
      return z.NEVER;
    }
    return normalized;
  });

export const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));

/** Upper bound protects the password hasher from very large inputs. */
export const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password must be at most 128 characters');

export const otpCodeSchema = z.string().regex(/^\d{6}$/, 'Enter the 6-digit code');

export const registerSchema = z.strictObject({
  phone: nigerianPhoneSchema,
  email: emailSchema.optional(),
  password: passwordSchema,
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  acceptTerms: z.literal(true, { error: 'You must accept the terms and privacy notice' }),
  /** An agent's referral code (6–16 letters/digits). */
  referralCode: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{6,16}$/, 'Enter a valid referral code')
    .optional(),
});
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.strictObject({
  /** Phone number (any Nigerian format) or email address. */
  identifier: z.string().trim().min(3).max(254),
  password: z.string().min(1).max(128),
});
export type LoginInput = z.infer<typeof loginSchema>;

export const verifyPhoneSchema = z.strictObject({
  phone: nigerianPhoneSchema,
  code: otpCodeSchema,
});

export const resendOtpSchema = z.strictObject({ phone: nigerianPhoneSchema });

export const passwordResetRequestSchema = z.strictObject({ phone: nigerianPhoneSchema });

export const passwordResetConfirmSchema = z.strictObject({
  phone: nigerianPhoneSchema,
  code: otpCodeSchema,
  newPassword: passwordSchema,
});

export const changePasswordSchema = z.strictObject({
  currentPassword: z.string().min(1).max(128),
  newPassword: passwordSchema,
});

export const totpCodeSchema = z.strictObject({ code: otpCodeSchema });

export const mfaLoginSchema = z.strictObject({
  mfaToken: z.string().min(1).max(2048),
  /** 6-digit TOTP or a recovery code (xxxxx-xxxxx). */
  code: z.string().trim().min(6).max(16),
});

export const refreshSchema = z.strictObject({
  /** Only for non-browser clients; browsers send the refresh cookie. */
  refreshToken: z.string().min(1).max(512).optional(),
});
