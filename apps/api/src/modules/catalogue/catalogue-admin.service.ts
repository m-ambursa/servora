import { Injectable, type OnModuleInit } from '@nestjs/common';
import { PERMISSIONS } from '@servora/shared';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import type { ServiceProduct } from '../../generated/prisma/client.js';
import { ApprovalService } from '../approvals/approval.service.js';

const koboStr = z.string().regex(/^(0|[1-9]\d{0,13})$/, 'integer kobo');

export const pricingSchema = z
  .strictObject({
    audience: z.enum(['CUSTOMER', 'AGENT']),
    agentTier: z
      .string()
      .trim()
      .regex(/^[A-Z_]{2,32}$/)
      .optional(),
    mode: z.enum(['FIXED', 'DISCOUNT_BPS', 'MARKUP_BPS']),
    priceKobo: koboStr.optional(),
    bps: z.number().int().min(0).max(5_000).optional(),
    feeKobo: koboStr.default('0'),
    reason: z.string().trim().min(5).max(500),
  })
  .refine(
    (p) =>
      p.mode === 'FIXED'
        ? p.priceKobo !== undefined && p.bps === undefined
        : p.bps !== undefined && p.priceKobo === undefined,
    {
      message: 'FIXED needs priceKobo; DISCOUNT_BPS/MARKUP_BPS need bps',
    },
  )
  .refine((p) => p.audience === 'AGENT' || p.agentTier === undefined, {
    message: 'agentTier applies to AGENT pricing only',
  });

type PricingInput = z.output<typeof pricingSchema>;

@Injectable()
export class CatalogueAdminService implements OnModuleInit {
  constructor(private readonly approvals: ApprovalService) {}

  onModuleInit(): void {
    this.approvals.register({
      action: 'pricing.publish',
      requestPermission: PERMISSIONS.PRICING_MANAGE,
      approvePermission: PERMISSIONS.PRICING_PUBLISH,
      execute: async (tx, approval, approver) => {
        const p = approval.payload as Record<string, string | number | null>;
        const productId = String(p.productId);
        const now = new Date();
        // Close the currently effective row for the same audience/tier, then open the new one.
        await tx.servicePricing.updateMany({
          where: {
            productId,
            audience: p.audience as 'CUSTOMER' | 'AGENT',
            agentTier: (p.agentTier as string | null) ?? null,
            OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
          },
          data: { effectiveTo: now },
        });
        const row = await tx.servicePricing.create({
          data: {
            productId,
            audience: p.audience as 'CUSTOMER' | 'AGENT',
            agentTier: (p.agentTier as string | null) ?? null,
            mode: p.mode as 'FIXED' | 'DISCOUNT_BPS' | 'MARKUP_BPS',
            priceKobo: p.priceKobo === null ? null : BigInt(p.priceKobo as string),
            bps: (p.bps as number | null) ?? null,
            feeKobo: BigInt(p.feeKobo as string),
            effectiveFrom: now,
            createdById: approver.userId,
          },
        });
        return { pricingId: row.id, productId };
      },
    });
  }

  assertPricingFits(product: ServiceProduct, body: PricingInput): void {
    if (body.mode === 'FIXED' && product.faceValueKobo === null) {
      throw AppError.validation([
        { path: 'mode', message: 'Variable-amount products must use DISCOUNT_BPS or MARKUP_BPS' },
      ]);
    }
  }

  pricingPayload(productId: string, body: PricingInput) {
    return {
      productId,
      audience: body.audience,
      agentTier: body.agentTier ?? null,
      mode: body.mode,
      priceKobo: body.priceKobo ?? null,
      bps: body.bps ?? null,
      feeKobo: body.feeKobo,
    };
  }
}
