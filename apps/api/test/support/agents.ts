import { expect } from 'vitest';
import { AgentsService } from '../../src/modules/agents/agents.service.js';
import { type TestContext, createCustomer } from './test-app.js';

export const AGENT_ADDRESS = { line: '12 Allen Avenue', city: 'Ikeja', state: 'Lagos' };

/** A customer who applied and was approved (approval through the service, not HTTP). */
export async function approvedAgent(
  ctx: TestContext,
  approverId: string,
  opts: { businessName?: string; tier?: 'BRONZE' | 'SILVER' | 'GOLD' | 'PLATINUM' } = {},
) {
  const user = await createCustomer(ctx);
  const applied = await ctx
    .http()
    .post('/api/v1/agents/application')
    .set({ Authorization: `Bearer ${user.accessToken}`, 'X-Forwarded-For': user.ip })
    .send({
      businessName: opts.businessName ?? 'Ada Phones',
      businessAddress: AGENT_ADDRESS,
      acceptAgentTerms: true,
    });
  expect(applied.status).toBe(201);
  await ctx.app
    .get(AgentsService)
    .approve(approverId, applied.body.id as string, opts.tier ? { tier: opts.tier } : {});
  return { ...user, agentId: applied.body.id as string };
}
