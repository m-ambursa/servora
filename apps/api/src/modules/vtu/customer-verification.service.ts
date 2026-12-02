import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { AppConfig } from '../../common/config/app-config.js';
import { AppError } from '../../common/errors/app-error.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { InjectRedis } from '../../common/redis/redis.module.js';
import { PricingService } from '../catalogue/pricing.service.js';
import { FulfilmentRegistry } from '../orders/fulfilment.registry.js';

export interface VerifiedCustomer {
  productId: string;
  identifier: string;
  customerName: string;
  details: Record<string, string>;
  renewalAmountKobo: bigint | null;
  minimumAmountKobo: bigint | null;
  verifiedAt: string;
}

const VERIFIABLE = new Set(['ELECTRICITY', 'CABLE_TV']);

/** Meter / smartcard numbers: digits only, allowing customers to paste with spaces or dashes. */
export function normaliseAccountNumber(input: unknown): string | null {
  if (typeof input !== 'string' && typeof input !== 'number') return null;
  const digits = String(input).replace(/[\s-]/g, '');
  return /^\d{6,20}$/.test(digits) ? digits : null;
}

export function maskAccountNumber(n: string): string {
  return n.length <= 6 ? '****' : `${n.slice(0, 3)}****${n.slice(-4)}`;
}

/**
 * Looks up a meter or smartcard with the provider before an order is accepted, and remembers the
 * answer briefly so the order can be checked against what the customer was shown (name, renewal
 * amount). Verification is a lookup only: no money moves.
 */
@Injectable()
export class CustomerVerificationService {
  private readonly logger = new Logger(CustomerVerificationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
    private readonly registry: FulfilmentRegistry,
    private readonly config: AppConfig,
    @InjectRedis() private readonly redis: Redis,
  ) {}

  private key(productId: string, identifier: string): string {
    return `svc-verify:${productId}:${identifier}`;
  }

  async verify(productId: string, rawIdentifier: string): Promise<VerifiedCustomer> {
    const identifier = normaliseAccountNumber(rawIdentifier);
    if (!identifier) {
      throw AppError.validation([
        { path: 'identifier', message: 'Enter a valid meter or smartcard number' },
      ]);
    }
    const product = await this.prisma.serviceProduct.findUnique({
      where: { id: productId },
      include: { service: true },
    });
    if (!product?.isActive || !product.service.isActive)
      throw AppError.notFound('PRODUCT_NOT_FOUND', 'Product not found');
    if (!VERIFIABLE.has(product.service.code)) {
      throw new AppError(
        'VERIFICATION_NOT_SUPPORTED',
        'This product does not need verification.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    const routes = await this.pricing.activeRoutes(productId);
    const candidates = routes.flatMap((r) => {
      const adapter = this.registry.provider(r.provider.code);
      return adapter?.verifyCustomer ? [{ adapter, route: r }] : [];
    });
    if (candidates.length === 0) {
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        'This service is temporarily unavailable.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    let lastError: unknown;
    for (const { adapter, route } of candidates) {
      try {
        const found = await adapter.verifyCustomer!({
          providerProductCode: route.providerProductCode,
          identifier,
        });
        if (!found) {
          throw new AppError(
            'CUSTOMER_NOT_FOUND',
            'We could not find that number. Check it and try again.',
            HttpStatus.UNPROCESSABLE_ENTITY,
          );
        }
        const verified: VerifiedCustomer = {
          productId,
          identifier,
          customerName: found.customerName,
          details: found.details,
          renewalAmountKobo: found.renewalAmountKobo ?? null,
          minimumAmountKobo: found.minimumAmountKobo ?? null,
          verifiedAt: new Date().toISOString(),
        };
        await this.redis.set(
          this.key(productId, identifier),
          JSON.stringify(verified, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
          'EX',
          this.config.get('CUSTOMER_VERIFICATION_TTL_SECONDS'),
        );
        return verified;
      } catch (err) {
        if (err instanceof AppError) throw err;
        lastError = err; // provider error: try the next route
      }
    }
    this.logger.warn(
      { err: lastError, productId },
      'Customer verification failed at every provider',
    );
    throw new AppError(
      'VERIFICATION_UNAVAILABLE',
      'We could not verify this number right now. Please try again shortly.',
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }

  async cached(productId: string, identifier: string): Promise<VerifiedCustomer | null> {
    const raw = await this.redis.get(this.key(productId, identifier));
    if (!raw) return null;
    const v = JSON.parse(raw) as Record<string, unknown>;
    return {
      ...(v as unknown as VerifiedCustomer),
      renewalAmountKobo:
        v.renewalAmountKobo === null || v.renewalAmountKobo === undefined
          ? null
          : BigInt(v.renewalAmountKobo as string),
      minimumAmountKobo:
        v.minimumAmountKobo === null || v.minimumAmountKobo === undefined
          ? null
          : BigInt(v.minimumAmountKobo as string),
    };
  }
}
