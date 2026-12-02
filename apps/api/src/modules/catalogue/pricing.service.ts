import { HttpStatus, Injectable } from '@nestjs/common';
import { applyBps } from '@servora/shared';
import { AppError } from '../../common/errors/app-error.js';
import { PrismaService, type PrismaTx } from '../../common/prisma/prisma.service.js';
import type {
  PricingAudience,
  ProductProviderRoute,
  ServicePricing,
  ServiceProvider,
} from '../../generated/prisma/client.js';

export interface QuoteInput {
  audience: PricingAudience;
  agentTier?: string | null;
  /** Required for variable-amount products (airtime, electricity). */
  amountKobo?: bigint;
}

export type RouteWithProvider = ProductProviderRoute & { provider: ServiceProvider };

export interface Quote {
  productId: string;
  serviceId: string;
  faceValueKobo: bigint;
  unitPriceKobo: bigint;
  feeKobo: bigint;
  totalKobo: bigint;
  /** Expected provider cost on the preferred route (null if no active route). */
  unitCostKobo: bigint | null;
  pricing: ServicePricing;
  snapshot: Record<string, string | number | null>;
}

export function routeCost(
  route: Pick<ProductProviderRoute, 'costKobo' | 'costBps'>,
  faceValueKobo: bigint,
): bigint {
  if (route.costKobo !== null) return route.costKobo;
  if (route.costBps !== null)
    return faceValueKobo - applyBps(faceValueKobo, route.costBps, 'FLOOR');
  return faceValueKobo;
}

/** Server-side price calculation. Clients never send prices; they send product + amount. */
@Injectable()
export class PricingService {
  constructor(private readonly prisma: PrismaService) {}

  async quote(productId: string, input: QuoteInput, tx?: PrismaTx): Promise<Quote> {
    const db = tx ?? this.prisma;
    const product = await db.serviceProduct.findUnique({
      where: { id: productId },
      include: { service: true },
    });
    if (!product || !product.isActive || !product.service.isActive) {
      throw AppError.notFound('PRODUCT_NOT_FOUND', 'This product is not available.');
    }

    let face: bigint;
    if (product.faceValueKobo !== null) {
      face = product.faceValueKobo;
    } else {
      if (input.amountKobo === undefined)
        throw AppError.validation([
          { path: 'amountKobo', message: 'Amount is required for this product' },
        ]);
      if (
        (product.minAmountKobo !== null && input.amountKobo < product.minAmountKobo) ||
        (product.maxAmountKobo !== null && input.amountKobo > product.maxAmountKobo)
      ) {
        throw AppError.validation([
          {
            path: 'amountKobo',
            message: `Amount must be between ${product.minAmountKobo ?? 0} and ${product.maxAmountKobo ?? 'any'} kobo`,
          },
        ]);
      }
      face = input.amountKobo;
    }

    const now = new Date();
    const candidates = await db.servicePricing.findMany({
      where: {
        productId,
        audience: input.audience,
        effectiveFrom: { lte: now },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
        AND: [
          {
            OR: [{ agentTier: null }, ...(input.agentTier ? [{ agentTier: input.agentTier }] : [])],
          },
        ],
      },
      orderBy: { effectiveFrom: 'desc' },
    });
    // Tier-specific pricing wins over the audience default.
    const pricing = candidates.find((p) => p.agentTier !== null) ?? candidates[0];
    if (!pricing)
      throw new AppError(
        'PRICE_NOT_AVAILABLE',
        'This product has no price configured.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );

    let unitPrice: bigint;
    switch (pricing.mode) {
      case 'FIXED':
        if (pricing.priceKobo === null)
          throw new AppError(
            'PRICE_NOT_AVAILABLE',
            'Price misconfigured.',
            HttpStatus.UNPROCESSABLE_ENTITY,
          );
        unitPrice = pricing.priceKobo;
        break;
      case 'DISCOUNT_BPS':
        unitPrice = face - applyBps(face, pricing.bps ?? 0, 'FLOOR');
        break;
      case 'MARKUP_BPS':
        unitPrice = face + applyBps(face, pricing.bps ?? 0, 'CEIL');
        break;
    }
    if (unitPrice <= 0n)
      throw new AppError(
        'PRICE_NOT_AVAILABLE',
        'Price misconfigured.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );

    const route = (await this.activeRoutes(productId, db))[0];
    const unitCost = route ? routeCost(route, face) : null;
    const total = unitPrice + pricing.feeKobo;
    return {
      productId,
      serviceId: product.serviceId,
      faceValueKobo: face,
      unitPriceKobo: unitPrice,
      feeKobo: pricing.feeKobo,
      totalKobo: total,
      unitCostKobo: unitCost,
      pricing,
      snapshot: {
        pricingId: pricing.id,
        mode: pricing.mode,
        bps: pricing.bps,
        priceKobo: pricing.priceKobo?.toString() ?? null,
        feeKobo: pricing.feeKobo.toString(),
        audience: pricing.audience,
        agentTier: pricing.agentTier,
        faceValueKobo: face.toString(),
        unitPriceKobo: unitPrice.toString(),
        expectedCostKobo: unitCost?.toString() ?? null,
        routeProvider: route?.provider.code ?? null,
      },
    };
  }

  /** Active routes on active providers, best (lowest priority number) first. */
  activeRoutes(productId: string, tx?: PrismaTx): Promise<RouteWithProvider[]> {
    return (tx ?? this.prisma).productProviderRoute.findMany({
      where: { productId, isActive: true, provider: { status: 'ACTIVE' } },
      include: { provider: true },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
    });
  }
}
