import { Injectable } from '@nestjs/common';
import { formatNaira } from '@servora/shared';
import { AppConfig } from '../../common/config/app-config.js';
import { EncryptionService } from '../../common/crypto/encryption.service.js';
import { AppError } from '../../common/errors/app-error.js';
import { buildPdf, type PdfLine } from '../../common/pdf/simple-pdf.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';

const STATUS: Record<string, string> = {
  PENDING_PAYMENT: 'Awaiting payment',
  PAID: 'Paid - processing',
  PROCESSING: 'Processing',
  SUCCESS: 'Successful',
  FAILED: 'Failed',
  REFUND_PENDING: 'Refund in progress',
  REFUNDED: 'Refunded',
  CANCELLED: 'Cancelled',
  REQUIRES_REVIEW: 'Under review',
};

const lagos = (d: Date) =>
  d.toLocaleString('en-NG', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short' });

/** Customer receipt for an order they own, as a one-page PDF. */
@Injectable()
export class ReceiptService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: EncryptionService,
    private readonly config: AppConfig,
  ) {}

  async pdf(userId: string, orderId: string): Promise<{ filename: string; body: Buffer }> {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, userId },
      include: {
        service: true,
        items: { include: { product: true } },
        payments: { where: { status: 'SUCCESS' }, orderBy: { createdAt: 'desc' }, take: 1 },
        providerTransactions: { where: { status: 'SUCCESS' }, take: 1 },
      },
    });
    if (!order) throw AppError.notFound('ORDER_NOT_FOUND', 'Order not found');
    if (order.status === 'PENDING_PAYMENT' || order.status === 'CANCELLED') {
      throw AppError.conflict(
        'RECEIPT_NOT_AVAILABLE',
        'A receipt is available once the order is paid.',
      );
    }

    const b = (order.beneficiary ?? {}) as Record<string, string | undefined>;
    const ptx = order.providerTransactions[0];
    const payment = order.payments[0];
    const rows: Array<[string, string]> = [
      ['Order number', order.orderNumber],
      ['Date', lagos(order.createdAt)],
      ['Status', STATUS[order.status] ?? order.status],
      ['Service', order.service.name],
      ['Product', order.items[0]?.product.name ?? order.service.name],
    ];
    if (b.phone) rows.push(['Phone number', b.phone]);
    if (b.meterNumber) rows.push(['Meter number', b.meterNumber]);
    if (b.smartcardNumber) rows.push(['Smartcard / IUC', b.smartcardNumber]);
    if (ptx?.tokenEnc && order.status === 'SUCCESS') {
      rows.push(['Token', this.crypto.decrypt(ptx.tokenEnc, `token:${ptx.id}`)]);
      if (ptx.units) rows.push(['Units', ptx.units]);
    }
    if (payment)
      rows.push([
        'Payment',
        `${payment.gateway === 'WALLET' ? 'Wallet' : 'Card / transfer'} - ${payment.reference}`,
      ]);
    if (order.completedAt) rows.push(['Completed', lagos(order.completedAt)]);

    const name = this.config.get('PLATFORM_NAME');
    const lines: PdfLine[] = [
      { text: name, x: 56, y: 780, size: 20, bold: true },
      { text: 'Payment receipt', x: 56, y: 758, size: 12, grey: 0.35 },
    ];
    let y = 712;
    for (const [k, v] of rows) {
      lines.push(
        { text: k, x: 56, y, size: 10, grey: 0.4 },
        { text: v.slice(0, 70), x: 200, y, size: 11, bold: k === 'Token' },
      );
      y -= 22;
    }
    y -= 10;
    const money: Array<[string, bigint]> = [['Subtotal', order.subtotalKobo]];
    if (order.feeKobo > 0n) money.push(['Service fee', order.feeKobo]);
    for (const [k, v] of money) {
      lines.push(
        { text: k, x: 56, y, size: 10, grey: 0.4 },
        { text: formatNaira(v), x: 200, y, size: 11 },
      );
      y -= 22;
    }
    lines.push(
      { text: 'Total paid', x: 56, y: y - 4, size: 12, bold: true },
      { text: formatNaira(order.totalKobo), x: 200, y: y - 4, size: 12, bold: true },
    );
    lines.push({
      text: `Questions? Contact support and quote ${order.orderNumber}.`,
      x: 56,
      y: 80,
      size: 9,
      grey: 0.4,
    });
    const body = buildPdf(
      lines,
      [
        { x1: 56, y1: 735, x2: 539, y2: 735 },
        { x1: 56, y1: y + 14, x2: 539, y2: y + 14 },
      ],
      {
        title: `${name} receipt ${order.orderNumber}`,
      },
    );
    return { filename: `receipt-${order.orderNumber}.pdf`, body };
  }
}
