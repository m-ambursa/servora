import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { AppConfig } from '../../common/config/app-config.js';
import { JobRegistry } from '../../common/jobs/job-registry.js';
import { JobsService } from '../../common/jobs/jobs.service.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  VTU_PROVIDERS,
  type VtuProviderAdapter,
} from '../../integrations/vtu/vtu-provider.port.js';
import { AuditService } from '../audit/audit.service.js';
import { FulfilmentRegistry } from '../orders/fulfilment.registry.js';

export interface SyncSummary {
  provider: string;
  items: number;
  productsCreated: number;
  faceValueChanged: Array<{ code: string; fromKobo: string | null; toKobo: string | null }>;
  routesCreated: number;
  routesDeactivated: number;
  productsDeactivated: number;
  skipped: Array<{ code: string; reason: string }>;
}

/**
 * Pulls a provider's product list into the catalogue.
 *
 * - New products and routes are created; new routes start at costBps 0 (the provider's actual
 *   charge is booked at settlement) and new products have no price, so they are not sellable until
 *   pricing is approved.
 * - Admin choices are never overwritten: name, isActive, sort order, min/max, route priority/cost.
 * - Face value changes (provider repriced a data plan) are applied and reported.
 * - Routes the provider no longer lists are deactivated; a product left with no active route is
 *   deactivated too. Reactivation is a deliberate admin action.
 */
@Injectable()
export class CatalogueSyncService implements OnModuleInit {
  private readonly logger = new Logger(CatalogueSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: FulfilmentRegistry,
    private readonly jobs: JobRegistry,
    private readonly scheduler: JobsService,
    private readonly audit: AuditService,
    private readonly config: AppConfig,
    @Inject(VTU_PROVIDERS) private readonly adapters: VtuProviderAdapter[],
  ) {}

  onModuleInit(): void {
    this.jobs.register({
      topic: 'catalogue.sync',
      queue: 'maintenance',
      attempts: 2,
      backoffMs: 60_000,
      handler: () => this.syncAll().then(() => undefined),
    });
    this.scheduler.registerSchedule({
      id: 'catalogue-sync',
      topic: 'catalogue.sync',
      everyMs: this.config.get('CATALOGUE_SYNC_HOURS') * 3_600_000,
    });
  }

  async syncAll(actorId: string | null = null): Promise<SyncSummary[]> {
    const out: SyncSummary[] = [];
    for (const a of this.adapters) {
      if (!a.catalogue || !this.registry.provider(a.code)) continue;
      try {
        out.push(await this.sync(a, actorId));
      } catch (err) {
        this.logger.error({ err, provider: a.code }, 'Catalogue sync failed');
      }
    }
    return out;
  }

  async sync(adapter: VtuProviderAdapter, actorId: string | null): Promise<SyncSummary> {
    const provider = await this.prisma.serviceProvider.findUniqueOrThrow({
      where: { code: adapter.code },
    });
    const items = await adapter.catalogue!();
    // An empty list is far more likely a provider glitch than "we sell nothing": change nothing.
    if (items.length === 0) throw new Error(`${adapter.code} returned an empty catalogue`);

    const services = new Map(
      (await this.prisma.service.findMany({ select: { id: true, code: true } })).map((s) => [
        s.code,
        s.id,
      ]),
    );
    const summary: SyncSummary = {
      provider: adapter.code,
      items: items.length,
      productsCreated: 0,
      faceValueChanged: [],
      routesCreated: 0,
      routesDeactivated: 0,
      productsDeactivated: 0,
      skipped: [],
    };
    const offered = new Set<string>();

    for (const item of items) {
      const serviceId = services.get(item.serviceCode);
      if (!serviceId) {
        summary.skipped.push({
          code: item.productCode,
          reason: `unknown service ${item.serviceCode}`,
        });
        continue;
      }
      offered.add(item.providerProductCode);
      await this.prisma.$transaction(async (tx) => {
        let product = await tx.serviceProduct.findUnique({ where: { code: item.productCode } });
        if (product && product.serviceId !== serviceId) {
          summary.skipped.push({
            code: item.productCode,
            reason: 'code belongs to another service',
          });
          return;
        }
        if (!product) {
          product = await tx.serviceProduct.create({
            data: {
              serviceId,
              code: item.productCode,
              name: item.name.slice(0, 160),
              networkOrBiller: item.networkOrBiller,
              faceValueKobo: item.faceValueKobo,
              minAmountKobo: item.faceValueKobo === null ? (item.minAmountKobo ?? null) : null,
              maxAmountKobo: item.faceValueKobo === null ? (item.maxAmountKobo ?? null) : null,
              attributes: item.publicAttributes,
            },
          });
          summary.productsCreated++;
        } else {
          const attrs = {
            ...(product.attributes as Record<string, unknown>),
            ...item.publicAttributes,
          };
          const faceChanged = product.faceValueKobo !== item.faceValueKobo;
          if (faceChanged) {
            summary.faceValueChanged.push({
              code: product.code,
              fromKobo: product.faceValueKobo?.toString() ?? null,
              toKobo: item.faceValueKobo?.toString() ?? null,
            });
          }
          await tx.serviceProduct.update({
            where: { id: product.id },
            data: {
              attributes: attrs as never,
              ...(faceChanged ? { faceValueKobo: item.faceValueKobo } : {}),
            },
          });
        }
        const route = await tx.productProviderRoute.findUnique({
          where: { productId_providerId: { productId: product.id, providerId: provider.id } },
        });
        if (!route) {
          await tx.productProviderRoute.create({
            data: {
              productId: product.id,
              providerId: provider.id,
              providerProductCode: item.providerProductCode,
              costBps: 0,
            },
          });
          summary.routesCreated++;
        } else if (route.providerProductCode !== item.providerProductCode) {
          await tx.productProviderRoute.update({
            where: { id: route.id },
            data: { providerProductCode: item.providerProductCode },
          });
        }
      });
    }

    // Routes for products the provider no longer offers.
    const stale = await this.prisma.productProviderRoute.findMany({
      where: {
        providerId: provider.id,
        isActive: true,
        providerProductCode: { notIn: [...offered] },
      },
      select: { id: true, productId: true },
    });
    for (const r of stale) {
      await this.prisma.$transaction(async (tx) => {
        await tx.productProviderRoute.update({ where: { id: r.id }, data: { isActive: false } });
        summary.routesDeactivated++;
        const remaining = await tx.productProviderRoute.count({
          where: { productId: r.productId, isActive: true },
        });
        if (remaining === 0) {
          const p = await tx.serviceProduct.updateMany({
            where: { id: r.productId, isActive: true },
            data: { isActive: false },
          });
          summary.productsDeactivated += p.count;
        }
      });
    }

    await this.audit.recordSafely({
      action: 'catalogue.sync',
      actorType: actorId ? 'STAFF' : 'SYSTEM',
      actorId,
      entityType: 'service_provider',
      entityId: provider.id,
      metadata: {
        ...summary,
        faceValueChanged: summary.faceValueChanged.slice(0, 200),
        skipped: summary.skipped.slice(0, 50),
      },
    });
    this.logger.log(
      {
        ...summary,
        faceValueChanged: summary.faceValueChanged.length,
        skipped: summary.skipped.length,
      },
      'Catalogue synced',
    );
    return summary;
  }
}
