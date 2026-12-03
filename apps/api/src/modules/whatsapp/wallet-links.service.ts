import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { AppConfig } from '../../common/config/app-config.js';
import { AppError } from '../../common/errors/app-error.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { InjectRedis } from '../../common/redis/redis.module.js';
import type { Principal } from '../../common/security/principal.js';
import { OrdersService } from '../orders/orders.service.js';
import { WalletService } from '../wallets/wallet.service.js';

interface LinkClaims {
  /** order id */
  o: string;
  /** user id */
  u: string;
  /** expiry, unix seconds */
  e: number;
  /** nonce: single use */
  n: string;
}

const b64url = (b: Buffer) => b.toString('base64url');

/**
 * Signed, short-lived, single-use links that let a WhatsApp customer pay an order from their
 * wallet on our website (ADR-0009). The PIN is entered on the web page, never in chat; the link
 * only works for the signed-in owner of the order.
 */
@Injectable()
export class WalletLinksService {
  private readonly key: Buffer;

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly wallets: WalletService,
    private readonly config: AppConfig,
    @InjectRedis() private readonly redis: Redis,
  ) {
    // Domain-separated from other HMAC uses of the same key.
    this.key = createHmac('sha256', Buffer.from(config.get('HMAC_KEY'), 'base64'))
      .update('wallet-link:v1')
      .digest();
  }

  /** Can this customer pay from their wallet at all (enabled, PIN set)? */
  async eligible(userId: string): Promise<boolean> {
    const type = await this.wallets.typeFor(userId);
    if (!(await this.wallets.isEnabled(type))) return false;
    const [wallet, user] = await Promise.all([
      this.wallets.find(userId, type),
      this.prisma.user.findUnique({ where: { id: userId }, select: { transactionPinHash: true } }),
    ]);
    return Boolean(wallet && wallet.status === 'ACTIVE' && user?.transactionPinHash);
  }

  create(userId: string, orderId: string): { url: string; expiresAt: Date } {
    const ttl = this.config.get('WALLET_LINK_TTL_SECONDS');
    const claims: LinkClaims = {
      o: orderId,
      u: userId,
      e: Math.floor(Date.now() / 1000) + ttl,
      n: b64url(randomBytes(12)),
    };
    const body = b64url(Buffer.from(JSON.stringify(claims)));
    const token = `${body}.${b64url(createHmac('sha256', this.key).update(body).digest())}`;
    return {
      url: `${this.config.get('WEB_APP_URL')}/pay/wallet?t=${token}`,
      expiresAt: new Date(claims.e * 1000),
    };
  }

  private verify(token: string): LinkClaims {
    const [body, sig] = token.split('.');
    const invalid = () =>
      new AppError('LINK_INVALID', 'This payment link is not valid.', HttpStatus.BAD_REQUEST);
    if (!body || !sig) throw invalid();
    const expected = createHmac('sha256', this.key).update(body).digest();
    const given = Buffer.from(sig, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw invalid();
    let claims: LinkClaims;
    try {
      claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as LinkClaims;
    } catch {
      throw invalid();
    }
    if (claims.e * 1000 < Date.now()) {
      throw new AppError(
        'LINK_EXPIRED',
        'This payment link has expired. Start again in WhatsApp.',
        HttpStatus.GONE,
      );
    }
    return claims;
  }

  private async claimsFor(user: Principal, token: string): Promise<LinkClaims> {
    const claims = this.verify(token);
    if (claims.u !== user.userId) {
      throw AppError.forbidden(
        'LINK_WRONG_ACCOUNT',
        'This link belongs to a different account. Sign in with the number you used on WhatsApp.',
      );
    }
    if (await this.redis.exists(`wallet-link:used:${claims.n}`)) {
      throw new AppError('LINK_USED', 'This payment link has already been used.', HttpStatus.GONE);
    }
    return claims;
  }

  async describe(user: Principal, token: string) {
    const claims = await this.claimsFor(user, token);
    const order = await this.prisma.order.findFirst({
      where: { id: claims.o, userId: user.userId },
      include: { service: true, items: { include: { product: true } } },
    });
    if (!order) throw AppError.notFound('ORDER_NOT_FOUND', 'Order not found');
    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      service: order.service.name,
      product: order.items[0]?.product.name ?? null,
      beneficiary: order.beneficiary,
      totalKobo: order.totalKobo.toString(),
      expiresAt: new Date(claims.e * 1000).toISOString(),
    };
  }

  async confirm(user: Principal, token: string, pin: string) {
    const claims = await this.claimsFor(user, token);
    const lock = `wallet-link:lock:${claims.n}`;
    if ((await this.redis.set(lock, '1', 'PX', 30_000, 'NX')) !== 'OK') {
      throw AppError.conflict('LINK_IN_USE', 'This payment is already being processed.');
    }
    try {
      const result = await this.orders.payWithWallet(user, claims.o, pin);
      // Spent only once payment succeeded: a mistyped PIN can be retried until the link expires.
      await this.redis.set(
        `wallet-link:used:${claims.n}`,
        '1',
        'EX',
        this.config.get('WALLET_LINK_TTL_SECONDS') + 60,
      );
      return result;
    } finally {
      await this.redis.del(lock);
    }
  }
}
