import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RetentionService } from '../src/modules/retention/retention.service.js';
import { type TestContext, createTestContext } from './support/test-app.js';

const DAY = 86_400_000;
let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
});

afterAll(async () => {
  await ctx.close();
});

describe('retention sweep', () => {
  it('deletes only operational records past their retention period', async () => {
    const now = new Date();
    const ago = (days: number) => new Date(now.getTime() - days * DAY);
    const tag = randomUUID().slice(0, 8);

    const otp = (createdAt: Date) =>
      ctx.prisma.otpCode.create({
        data: {
          destination: `+23480${tag}`,
          purpose: 'PHONE_VERIFICATION',
          codeHash: randomUUID().replaceAll('-', ''),
          expiresAt: new Date(createdAt.getTime() + 300_000),
          createdAt,
        },
      });
    const oldOtp = await otp(ago(31));
    const freshOtp = await otp(ago(29));

    const outbox = (dedupe: string, publishedAt: Date | null) =>
      ctx.prisma.outboxEvent.create({
        data: { topic: 'test.noop', dedupeKey: `${tag}:${dedupe}`, payload: {}, publishedAt },
      });
    const oldPublished = await outbox('old', ago(31));
    const recentPublished = await outbox('recent', ago(5));
    const unpublished = await outbox('pending', null);

    const webhook = (id: string, processedAt: Date | null) =>
      ctx.prisma.webhookEvent.create({
        data: {
          source: 'retention-test',
          externalEventId: `${tag}:${id}`,
          signatureValid: true,
          payload: {},
          processedAt,
          receivedAt: processedAt ?? now,
        },
      });
    const oldWebhook = await webhook('old', ago(401));
    const keptWebhook = await webhook('kept', ago(399));
    const unprocessed = await webhook('pending', null);

    const removed = await ctx.app.get(RetentionService).sweep(now);
    expect(removed.otp_codes).toBeGreaterThanOrEqual(1);

    const exists = async (
      model: { count: (a: { where: { id: string } }) => Promise<number> },
      id: string,
    ) => (await model.count({ where: { id } })) === 1;
    expect(await exists(ctx.prisma.otpCode, oldOtp.id)).toBe(false);
    expect(await exists(ctx.prisma.otpCode, freshOtp.id)).toBe(true);
    expect(await exists(ctx.prisma.outboxEvent, oldPublished.id)).toBe(false);
    expect(await exists(ctx.prisma.outboxEvent, recentPublished.id)).toBe(true);
    expect(await exists(ctx.prisma.outboxEvent, unpublished.id)).toBe(true);
    expect(await exists(ctx.prisma.webhookEvent, oldWebhook.id)).toBe(false);
    expect(await exists(ctx.prisma.webhookEvent, keptWebhook.id)).toBe(true);
    expect(await exists(ctx.prisma.webhookEvent, unprocessed.id)).toBe(true);

    const audit = await ctx.prisma.auditLog.findFirst({
      where: { action: 'retention.sweep' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit?.outcome).toBe('SUCCESS');
  });
});
