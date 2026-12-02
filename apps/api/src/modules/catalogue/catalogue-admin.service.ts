import { Injectable, type OnModuleInit } from '@nestjs/common';
import { PERMISSIONS } from '@servora/shared';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import type { ServiceProduct } from '../../generated/prisma/client.js';
import type { PrismaTx } from '../../common/prisma/prisma.service.js';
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

export const bulkPricingSchema = z
  .strictObject({
    serviceId: z.uuid(),
    networkOrBiller: z.string().trim().min(1).max(64).optional(),
    audience: z.enum(['CUSTOMER', 'AGENT']),
    agentTier: z
      .string()
      .trim()
      .regex(/^[A-Z_]{2,32}$/)
      .optional(),
    mode: z.enum(['DISCOUNT_BPS', 'MARKUP_BPS']),
    bps: z.number().int().min(0).max(5_000),
    feeKobo: koboStr.default('0'),
    onlyUnpriced: z.boolean().default(true),
    reason: z.string().trim().min(5).max(500),
  })
  .refine((p) => p.audience === 'AGENT' || p.agentTier === undefined, {
    message: 'agentTier applies to AGENT pricing only',
  });

interface PricingPayload {
  productId: string;
  audience: 'CUSTOMER' | 'AGENT';
  agentTier: string | null;
  mode: 'FIXED' | 'DISCOUNT_BPS' | 'MARKUP_BPS';
  priceKobo: string | null;
  bps: number | null;
  feeKobo: string;
}

export interface BulkPricingPayload {
  serviceId: string;
  networkOrBiller: string | null;
  audience: 'CUSTOMER' | 'AGENT';
  agentTier: string | null;
  mode: 'DISCOUNT_BPS' | 'MARKUP_BPS';
  bps: number;
  feeKobo: string;
  onlyUnpriced: boolean;
}

@Injectable()
export class CatalogueAdminService implements OnModuleInit {
  constructor(private readonly approvals: ApprovalService) {}

  onModuleInit(): void {
    this.approvals.register({
      action: 'pricing.publish',
      requestPermission: PERMISSIONS.PRICING_MANAGE,
      approvePermission: PERMISSIONS.PRICING_PUBLISH,
      execute: async (tx, approval, approver) => {
        const p = approval.payload as unknown as PricingPayload;
        const pricingId = await this.publish(tx, p, approver.userId);
        return { pricingId, productId: p.productId };
      },
    });
    this.approvals.register({
      action: 'pricing.publish_bulk',
      requestPermission: PERMISSIONS.PRICING_MANAGE,
      approvePermission: PERMISSIONS.PRICING_PUBLISH,
      execute: async (tx, approval, approver) => {
        const p = approval.payload as unknown as BulkPricingPayload;
        // Re-evaluated at approval time: products synced since the request are included.
        const products = await this.bulkTargets(tx, p);
        for (const product of products) {
          await this.publish(
            tx,
            {
              productId: product.id,
              audience: p.audience,
              agentTier: p.agentTier,
              mode: p.mode,
              priceKobo: null,
              bps: p.bps,
              feeKobo: p.feeKobo,
            },
            approver.userId,
          );
        }
        return { published: products.length, productIds: products.slice(0, 500).map((x) => x.id) };
      },
    });
  }

  /** Closes the currently effective row for the same audience/tier and opens the new one. */
  private async publish(tx: PrismaTx, p: PricingPayload, approverId: string): Promise<string> {
    const now = new Date();
    await tx.servicePricing.updateMany({
      where: {
        productId: p.productId,
        audience: p.audience,
        agentTier: p.agentTier,
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
      },
      data: { effectiveTo: now },
    });
    const row = await tx.servicePricing.create({
      data: {
        productId: p.productId,
        audience: p.audience,
        agentTier: p.agentTier,
        mode: p.mode,
        priceKobo: p.priceKobo === null ? null : BigInt(p.priceKobo),
        bps: p.bps,
        feeKobo: BigInt(p.feeKobo),
        effectiveFrom: now,
        createdById: approverId,
      },
    });
    return row.id;
  }

  /** Active products of a service (optionally one network/biller), optionally only unpriced ones. */
  async bulkTargets(db: PrismaTx, p: BulkPricingPayload) {
    const now = new Date();
    return db.serviceProduct.findMany({
      where: {
        serviceId: p.serviceId,
        isActive: true,
        ...(p.networkOrBiller ? { networkOrBiller: p.networkOrBiller } : {}),
        ...(p.onlyUnpriced
          ? {
              pricing: {
                none: {
                  audience: p.audience,
                  agentTier: p.agentTier,
                  effectiveFrom: { lte: now },
                  OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
                },
              },
            }
          : {}),
      },
      select: { id: true, code: true, faceValueKobo: true },
      orderBy: { code: 'asc' },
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
