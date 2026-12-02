import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AppError } from '../../common/errors/app-error.js';
import { kobo } from '../../common/money/kobo.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { Public } from '../../common/security/decorators.js';
import { PricingService } from './pricing.service.js';

/** Public catalogue with customer prices. Agents get their own price at quote/order time. */
@ApiTags('catalogue')
@Controller('services')
export class CatalogueController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
  ) {}

  @Get()
  @Public()
  @ApiOperation({ summary: 'Active services by category' })
  async list() {
    const categories = await this.prisma.serviceCategory.findMany({
      orderBy: { sortOrder: 'asc' },
      include: { services: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } } },
    });
    return {
      categories: categories
        .filter((c) => c.services.length > 0)
        .map((c) => ({
          code: c.code,
          name: c.name,
          services: c.services.map((s) => ({
            id: s.id,
            code: s.code,
            name: s.name,
            description: s.description,
            kind: s.kind,
          })),
        })),
    };
  }

  @Get(':id/products')
  @Public()
  @ApiOperation({ summary: 'Active products of a service with customer prices' })
  async products(@Param('id', new ParseUUIDPipe()) id: string) {
    const service = await this.prisma.service.findUnique({
      where: { id },
      include: {
        // Products without an effective customer price (e.g. freshly synced) are not shown.
        products: {
          where: {
            isActive: true,
            pricing: {
              some: {
                audience: 'CUSTOMER',
                agentTier: null,
                effectiveFrom: { lte: new Date() },
                OR: [{ effectiveTo: null }, { effectiveTo: { gt: new Date() } }],
              },
            },
          },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        },
      },
    });
    if (!service?.isActive) throw AppError.notFound('SERVICE_NOT_FOUND', 'Service not found');
    const products = await Promise.all(
      service.products.map(async (p) => {
        let price: { unitPriceKobo: string; feeKobo: string } | null = null;
        if (p.faceValueKobo !== null) {
          const q = await this.pricing.quote(p.id, { audience: 'CUSTOMER' }).catch(() => null);
          if (q) price = { unitPriceKobo: kobo(q.unitPriceKobo), feeKobo: kobo(q.feeKobo) };
        }
        return {
          id: p.id,
          code: p.code,
          name: p.name,
          networkOrBiller: p.networkOrBiller,
          attributes: p.attributes,
          faceValueKobo: kobo(p.faceValueKobo),
          minAmountKobo: kobo(p.minAmountKobo),
          maxAmountKobo: kobo(p.maxAmountKobo),
          price,
        };
      }),
    );
    return {
      service: { id: service.id, code: service.code, name: service.name, kind: service.kind },
      products,
    };
  }
}
