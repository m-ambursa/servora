import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service.js';

export interface BotProduct {
  id: string;
  code: string;
  name: string;
  networkOrBiller: string | null;
  faceValueKobo: bigint | null;
  minAmountKobo: bigint | null;
  maxAmountKobo: bigint | null;
  attributes: Record<string, unknown>;
}

/** What the bot may offer: active products of active services with a published customer price. */
@Injectable()
export class BotCatalogue {
  constructor(private readonly prisma: PrismaService) {}

  async products(serviceCode: string, networkOrBiller?: string): Promise<BotProduct[]> {
    const now = new Date();
    const rows = await this.prisma.serviceProduct.findMany({
      where: {
        isActive: true,
        service: { code: serviceCode, isActive: true },
        ...(networkOrBiller ? { networkOrBiller } : {}),
        pricing: {
          some: {
            audience: 'CUSTOMER',
            agentTier: null,
            effectiveFrom: { lte: now },
            OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
          },
        },
      },
      orderBy: [{ sortOrder: 'asc' }, { faceValueKobo: 'asc' }, { name: 'asc' }],
    });
    return rows.map((p) => ({ ...p, attributes: (p.attributes ?? {}) as Record<string, unknown> }));
  }

  async billers(serviceCode: string): Promise<string[]> {
    const set = new Set<string>();
    for (const p of await this.products(serviceCode))
      if (p.networkOrBiller) set.add(p.networkOrBiller);
    return [...set];
  }
}
