import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { PERMISSIONS } from '@servora/shared';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { kobo } from '../../common/money/kobo.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { isUniqueViolation } from '../../common/prisma/prisma-errors.js';
import {
  CurrentUser,
  RequirePermissions,
  RequireStepUp,
} from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { ApiZodBody, ZodPipe } from '../../common/validation/zod.js';
import { ApprovalService } from '../approvals/approval.service.js';
import { AuditService } from '../audit/audit.service.js';
import {
  type BulkPricingPayload,
  bulkPricingSchema,
  CatalogueAdminService,
  pricingSchema,
} from './catalogue-admin.service.js';

const koboStr = z
  .string()
  .regex(/^(0|[1-9]\d{0,13})$/, 'integer kobo')
  .transform((v) => BigInt(v));
const code = z
  .string()
  .trim()
  .regex(/^[A-Z0-9_]{2,64}$/, 'UPPER_SNAKE_CASE');

const updateServiceSchema = z.strictObject({
  name: z.string().trim().min(2).max(120).optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
});

const productSchema = z
  .strictObject({
    serviceId: z.uuid(),
    code: z
      .string()
      .trim()
      .regex(/^[A-Z0-9_-]{2,96}$/),
    name: z.string().trim().min(2).max(160),
    networkOrBiller: z.string().trim().max(64).optional(),
    faceValueKobo: koboStr.optional(),
    minAmountKobo: koboStr.optional(),
    maxAmountKobo: koboStr.optional(),
    attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
  })
  .refine(
    (p) =>
      p.faceValueKobo !== undefined ||
      (p.minAmountKobo !== undefined && p.maxAmountKobo !== undefined),
    {
      message:
        'Fixed products need faceValueKobo; variable products need minAmountKobo and maxAmountKobo',
    },
  )
  .refine(
    (p) =>
      p.minAmountKobo === undefined ||
      p.maxAmountKobo === undefined ||
      p.minAmountKobo <= p.maxAmountKobo,
    {
      message: 'minAmountKobo must not exceed maxAmountKobo',
    },
  );

const updateProductSchema = z
  .strictObject({
    name: z.string().trim().min(2).max(160).optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    minAmountKobo: koboStr.optional(),
    maxAmountKobo: koboStr.optional(),
  })
  .refine(
    (p) =>
      p.minAmountKobo === undefined ||
      p.maxAmountKobo === undefined ||
      p.minAmountKobo <= p.maxAmountKobo,
    { message: 'minAmountKobo must not exceed maxAmountKobo' },
  );

const providerSchema = z.strictObject({
  code,
  name: z.string().trim().min(2).max(120),
  capabilities: z.record(z.string(), z.boolean()).optional(),
});
const providerStatusSchema = z.strictObject({
  status: z.enum(['ACTIVE', 'DISABLED']),
  reason: z.string().trim().min(5).max(500),
});

const routeSchema = z
  .strictObject({
    providerProductCode: z.string().trim().min(1).max(128),
    costKobo: koboStr.optional(),
    costBps: z.number().int().min(0).max(10_000).optional(),
    priority: z.number().int().min(1).max(1000).default(100),
    isActive: z.boolean().default(true),
  })
  .refine((r) => (r.costKobo === undefined) !== (r.costBps === undefined), {
    message: 'Provide exactly one of costKobo or costBps',
  });

@ApiTags('admin')
@Controller('admin/catalogue')
export class AdminCatalogueController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: CatalogueAdminService,
    private readonly approvals: ApprovalService,
    private readonly audit: AuditService,
  ) {}

  @Get('services')
  @RequirePermissions(PERMISSIONS.SERVICES_READ)
  async services() {
    const services = await this.prisma.service.findMany({
      orderBy: [{ category: { sortOrder: 'asc' } }, { sortOrder: 'asc' }],
      include: {
        category: true,
        products: {
          orderBy: { sortOrder: 'asc' },
          include: { routes: { include: { provider: true } } },
        },
      },
    });
    return {
      services: services.map((s) => ({
        id: s.id,
        code: s.code,
        name: s.name,
        kind: s.kind,
        isActive: s.isActive,
        category: s.category.code,
        products: s.products.map((p) => ({
          id: p.id,
          code: p.code,
          name: p.name,
          isActive: p.isActive,
          networkOrBiller: p.networkOrBiller,
          faceValueKobo: kobo(p.faceValueKobo),
          minAmountKobo: kobo(p.minAmountKobo),
          maxAmountKobo: kobo(p.maxAmountKobo),
          routes: p.routes.map((r) => ({
            providerId: r.providerId,
            provider: r.provider.code,
            providerProductCode: r.providerProductCode,
            costKobo: kobo(r.costKobo),
            costBps: r.costBps,
            priority: r.priority,
            isActive: r.isActive,
          })),
        })),
      })),
    };
  }

  @Patch('services/:id')
  @RequirePermissions(PERMISSIONS.SERVICES_MANAGE)
  @ApiZodBody(updateServiceSchema)
  async updateService(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(updateServiceSchema)) body: z.output<typeof updateServiceSchema>,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.service.findUnique({ where: { id } });
      if (!before) throw AppError.notFound('SERVICE_NOT_FOUND', 'Service not found');
      const after = await tx.service.update({ where: { id }, data: body });
      await this.audit.record(
        {
          action: 'catalogue.service.update',
          entityType: 'service',
          entityId: id,
          before: { isActive: before.isActive, name: before.name },
          after: body,
        },
        tx,
      );
      return { id: after.id, isActive: after.isActive };
    });
  }

  @Post('products')
  @RequirePermissions(PERMISSIONS.SERVICES_MANAGE)
  @ApiZodBody(productSchema)
  async createProduct(@Body(new ZodPipe(productSchema)) body: z.output<typeof productSchema>) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const p = await tx.serviceProduct.create({
          data: { ...body, attributes: body.attributes ?? {} },
        });
        await this.audit.record(
          {
            action: 'catalogue.product.create',
            entityType: 'service_product',
            entityId: p.id,
            after: { code: p.code, serviceId: p.serviceId },
          },
          tx,
        );
        return { id: p.id, code: p.code };
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw AppError.conflict('PRODUCT_CODE_TAKEN', 'A product with this code already exists.');
      throw err;
    }
  }

  @Patch('products/:id')
  @RequirePermissions(PERMISSIONS.SERVICES_MANAGE)
  @ApiZodBody(updateProductSchema)
  async updateProduct(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(updateProductSchema)) body: z.output<typeof updateProductSchema>,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const product = await tx.serviceProduct.findUnique({ where: { id } });
      if (!product) throw AppError.notFound('PRODUCT_NOT_FOUND', 'Product not found');
      if (
        product.faceValueKobo !== null &&
        (body.minAmountKobo !== undefined || body.maxAmountKobo !== undefined)
      ) {
        throw AppError.validation([
          { path: 'minAmountKobo', message: 'Fixed-price products have no amount range' },
        ]);
      }
      const min = body.minAmountKobo ?? product.minAmountKobo;
      const max = body.maxAmountKobo ?? product.maxAmountKobo;
      if (min !== null && max !== null && min > max) {
        throw AppError.validation([
          { path: 'minAmountKobo', message: 'minAmountKobo must not exceed maxAmountKobo' },
        ]);
      }
      await tx.serviceProduct.update({ where: { id }, data: body });
      await this.audit.record(
        {
          action: 'catalogue.product.update',
          entityType: 'service_product',
          entityId: id,
          after: {
            ...body,
            minAmountKobo: body.minAmountKobo?.toString(),
            maxAmountKobo: body.maxAmountKobo?.toString(),
          },
        },
        tx,
      );
      return { id };
    });
  }

  @Get('providers')
  @RequirePermissions(PERMISSIONS.PROVIDERS_READ)
  async providers() {
    const rows = await this.prisma.serviceProvider.findMany({ orderBy: { code: 'asc' } });
    // Explicit DTO: the balance columns are bigint, which JSON cannot carry.
    return {
      providers: rows.map((p) => ({
        id: p.id,
        code: p.code,
        name: p.name,
        status: p.status,
        capabilities: p.capabilities,
        lastBalanceKobo: kobo(p.lastBalanceKobo),
        balanceCheckedAt: p.balanceCheckedAt,
        lowBalanceThresholdKobo: kobo(p.lowBalanceThresholdKobo),
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      })),
    };
  }

  @Post('providers')
  @RequirePermissions(PERMISSIONS.PROVIDERS_MANAGE)
  @RequireStepUp()
  @ApiZodBody(providerSchema)
  async createProvider(@Body(new ZodPipe(providerSchema)) body: z.output<typeof providerSchema>) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const p = await tx.serviceProvider.create({
          data: { code: body.code, name: body.name, capabilities: body.capabilities ?? {} },
        });
        await this.audit.record(
          {
            action: 'catalogue.provider.create',
            entityType: 'service_provider',
            entityId: p.id,
            after: { code: p.code },
          },
          tx,
        );
        return { id: p.id, code: p.code, status: p.status };
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw AppError.conflict('PROVIDER_CODE_TAKEN', 'A provider with this code already exists.');
      throw err;
    }
  }

  @Post('providers/:id/status')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.PROVIDERS_MANAGE)
  @RequireStepUp()
  @ApiZodBody(providerStatusSchema)
  async providerStatus(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(providerStatusSchema)) body: z.output<typeof providerStatusSchema>,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.serviceProvider.updateMany({
        where: { id },
        data: { status: body.status },
      });
      if (updated.count !== 1) throw AppError.notFound('PROVIDER_NOT_FOUND', 'Provider not found');
      await this.audit.record(
        {
          action: 'catalogue.provider.status',
          entityType: 'service_provider',
          entityId: id,
          after: { status: body.status },
          metadata: { reason: body.reason },
        },
        tx,
      );
      return { id, status: body.status };
    });
  }

  @Put('products/:productId/routes/:providerId')
  @RequirePermissions(PERMISSIONS.PROVIDERS_MANAGE)
  @ApiOperation({
    summary: 'Create or update the route (provider product code, cost, priority) for a product',
  })
  @ApiZodBody(routeSchema)
  async upsertRoute(
    @Param('productId', new ParseUUIDPipe()) productId: string,
    @Param('providerId', new ParseUUIDPipe()) providerId: string,
    @Body(new ZodPipe(routeSchema)) body: z.output<typeof routeSchema>,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const data = {
        providerProductCode: body.providerProductCode,
        costKobo: body.costKobo ?? null,
        costBps: body.costBps ?? null,
        priority: body.priority,
        isActive: body.isActive,
      };
      const route = await tx.productProviderRoute.upsert({
        where: { productId_providerId: { productId, providerId } },
        update: data,
        create: { productId, providerId, ...data },
      });
      await this.audit.record(
        {
          action: 'catalogue.route.upsert',
          entityType: 'product_provider_route',
          entityId: route.id,
          after: { ...data, costKobo: kobo(data.costKobo) },
        },
        tx,
      );
      return { id: route.id };
    });
  }

  @Get('products/:id/pricing')
  @RequirePermissions(PERMISSIONS.SERVICES_READ)
  async pricingHistory(@Param('id', new ParseUUIDPipe()) id: string) {
    const rows = await this.prisma.servicePricing.findMany({
      where: { productId: id },
      orderBy: { effectiveFrom: 'desc' },
    });
    return {
      pricing: rows.map((r) => ({ ...r, priceKobo: kobo(r.priceKobo), feeKobo: kobo(r.feeKobo) })),
    };
  }

  @Post('products/:id/pricing')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSIONS.PRICING_MANAGE)
  @ApiOperation({
    summary: 'Propose a new price (takes effect when another staff member approves it)',
  })
  @ApiZodBody(pricingSchema)
  async proposePricing(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(pricingSchema)) body: z.output<typeof pricingSchema>,
  ) {
    const product = await this.prisma.serviceProduct.findUnique({ where: { id } });
    if (!product) throw AppError.notFound('PRODUCT_NOT_FOUND', 'Product not found');
    this.admin.assertPricingFits(product, body);
    const approval = await this.prisma.$transaction((tx) =>
      this.approvals.request(tx, {
        action: 'pricing.publish',
        entityType: 'service_product',
        entityId: id,
        payload: this.admin.pricingPayload(id, body),
        reason: body.reason,
        requester: actor,
      }),
    );
    return { approvalId: approval.id, status: approval.status };
  }

  @Post('pricing/bulk')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSIONS.PRICING_MANAGE)
  @ApiOperation({
    summary:
      'Propose DISCOUNT_BPS / MARKUP_BPS pricing for many products of a service (four-eyes approval)',
  })
  @ApiZodBody(bulkPricingSchema)
  async proposeBulkPricing(
    @CurrentUser() actor: Principal,
    @Body(new ZodPipe(bulkPricingSchema)) body: z.output<typeof bulkPricingSchema>,
  ) {
    const service = await this.prisma.service.findUnique({ where: { id: body.serviceId } });
    if (!service) throw AppError.notFound('SERVICE_NOT_FOUND', 'Service not found');
    const payload: BulkPricingPayload = {
      serviceId: body.serviceId,
      networkOrBiller: body.networkOrBiller ?? null,
      audience: body.audience,
      agentTier: body.agentTier ?? null,
      mode: body.mode,
      bps: body.bps,
      feeKobo: body.feeKobo,
      onlyUnpriced: body.onlyUnpriced,
    };
    const targets = await this.admin.bulkTargets(this.prisma, payload);
    if (targets.length === 0) {
      throw new AppError(
        'NO_MATCHING_PRODUCTS',
        'No products match this selection.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    const approval = await this.prisma.$transaction((tx) =>
      this.approvals.request(tx, {
        action: 'pricing.publish_bulk',
        entityType: 'service',
        entityId: body.serviceId,
        payload: { ...payload },
        reason: body.reason,
        requester: actor,
      }),
    );
    return {
      approvalId: approval.id,
      status: approval.status,
      matchingProducts: targets.length,
      sample: targets.slice(0, 20).map((t) => t.code),
    };
  }
}
