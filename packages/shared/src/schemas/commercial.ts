import { z } from 'zod';
import { AGENT_TIERS, COMMISSION_KINDS } from '../commission.js';
import { emailSchema, nigerianPhoneSchema } from './auth.js';
import { addressSchema } from './service-requests.js';

const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const koboString = z.string().regex(/^(0|[1-9]\d*)$/, 'Amount must be whole kobo');
const positiveKobo = z.string().regex(/^[1-9]\d*$/, 'Amount must be more than zero');

// ── Referrals ──

/** Agent referral codes: 6–16 letters/digits, case-insensitive (stored upper case). */
export const referralCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{6,16}$/, 'Enter a valid referral code');

// ── Agents ──

export const agentApplicationSchema = z.strictObject({
  businessName: text(2, 160),
  businessAddress: addressSchema,
  referralCode: referralCodeSchema.optional(),
  acceptAgentTerms: z.literal(true, { error: 'You must accept the agent terms' }),
});
export type AgentApplicationInput = z.infer<typeof agentApplicationSchema>;

export const AGENT_STATUSES = ['PENDING', 'APPROVED', 'SUSPENDED', 'REJECTED'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

export const agentTierSchema = z.enum(AGENT_TIERS);

// ── Commission rules ──

const optionalDate = z.iso.datetime({ offset: true }).optional();

export const commissionRuleSchema = z
  .strictObject({
    serviceId: z.uuid(),
    productId: z.uuid().optional(),
    agentTier: agentTierSchema.optional(),
    kind: z.enum(COMMISSION_KINDS),
    name: text(2, 120).optional(),
    bps: z.number().int().min(0).max(10_000).optional(),
    flatKobo: koboString.optional(),
    capKobo: positiveKobo.optional(),
    effectiveFrom: optionalDate,
    effectiveTo: optionalDate,
  })
  .refine((r) => r.bps !== undefined || r.flatKobo !== undefined, {
    message: 'Give a percentage, a flat amount, or both',
    path: ['bps'],
  })
  .refine((r) => (r.bps ?? 0) > 0 || BigInt(r.flatKobo ?? '0') > 0n, {
    message: 'The commission must be more than zero',
    path: ['bps'],
  })
  .refine(
    (r) =>
      !r.effectiveTo ||
      new Date(r.effectiveTo).getTime() > new Date(r.effectiveFrom ?? Date.now()).getTime(),
    { message: 'The end must be after the start', path: ['effectiveTo'] },
  );
export type CommissionRuleInput = z.infer<typeof commissionRuleSchema>;

export const commissionPreviewSchema = z.strictObject({
  rule: commissionRuleSchema,
  /** Sale amounts to show the rule on; defaults to a few typical amounts. */
  sampleAmountsKobo: z.array(positiveKobo).max(10).optional(),
});

// ── Reserved (dedicated) bank accounts for wallet funding ──

/**
 * The bank's KYC for a dedicated account needs a BVN or NIN. It is passed to the payment
 * gateway once and never stored by Servora.
 */
export const reservedAccountRequestSchema = z.strictObject({
  idType: z.enum(['BVN', 'NIN']),
  idNumber: z.string().regex(/^\d{11}$/, 'Enter the 11-digit number'),
  /** Needed only when the account has no email address. */
  email: emailSchema.optional(),
});
export type ReservedAccountRequestInput = z.infer<typeof reservedAccountRequestSchema>;

// ── Organisations (corporate accounts) ──

export const ORGANIZATION_ROLES = ['OWNER', 'ADMIN', 'BUYER', 'VIEWER'] as const;
export type OrganizationRole = (typeof ORGANIZATION_ROLES)[number];

/** What each organisation role may do. */
export const ORGANIZATION_ROLE_RIGHTS: Record<
  OrganizationRole,
  { buy: boolean; fund: boolean; manageMembers: boolean; statements: boolean }
> = {
  OWNER: { buy: true, fund: true, manageMembers: true, statements: true },
  ADMIN: { buy: true, fund: true, manageMembers: true, statements: true },
  BUYER: { buy: true, fund: false, manageMembers: false, statements: false },
  VIEWER: { buy: false, fund: false, manageMembers: false, statements: true },
};

export const rcNumberSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^(RC|BN|IT)?\s?\d{4,10}$/, 'Enter the RC or BN number (for example RC 1234567)');

export const createOrganizationSchema = z.strictObject({
  name: text(2, 200),
  rcNumber: rcNumberSchema.optional(),
  billingEmail: emailSchema.optional(),
  address: addressSchema.optional(),
});
export type CreateOrganizationInput = z.infer<typeof createOrganizationSchema>;

export const addMemberSchema = z.strictObject({
  /** The member's phone number or email; they must already have an account. */
  identifier: z.union([nigerianPhoneSchema, emailSchema]),
  role: z.enum(ORGANIZATION_ROLES),
  monthlySpendLimitKobo: koboString.nullable().optional(),
});
export type AddMemberInput = z.infer<typeof addMemberSchema>;

export const updateMemberSchema = z
  .strictObject({
    role: z.enum(ORGANIZATION_ROLES).optional(),
    monthlySpendLimitKobo: koboString.nullable().optional(),
  })
  .refine((v) => v.role !== undefined || v.monthlySpendLimitKobo !== undefined, {
    message: 'Nothing to change',
  });

/**
 * Report date ranges: inclusive Lagos calendar days (`YYYY-MM-DD`). The API checks order and
 * length, so this stays a plain object that can be extended with paging.
 */
export const dateRangeSchema = z.object({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});
