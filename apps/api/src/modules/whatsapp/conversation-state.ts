import { Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { AppConfig } from '../../common/config/app-config.js';
import { InjectRedis } from '../../common/redis/redis.module.js';

export type Flow = 'AIRTIME' | 'DATA' | 'ELECTRICITY' | 'CABLE' | 'TRACK' | 'PAY';

export interface ConversationState {
  flow: Flow;
  step: string;
  data: Record<string, string>;
  /** Invalid answers in a row on this step. */
  errors?: number;
}

/**
 * Short-lived conversation state in Redis with a sliding TTL; durable records (orders,
 * transcripts) live in PostgreSQL. A lock serialises processing per WhatsApp user.
 */
@Injectable()
export class ConversationStateStore {
  constructor(
    @InjectRedis() private readonly redis: Redis,
    private readonly config: AppConfig,
  ) {}

  private key(waId: string) {
    return `wa:state:${waId}`;
  }

  async get(waId: string): Promise<ConversationState | null> {
    const raw = await this.redis.get(this.key(waId));
    return raw ? (JSON.parse(raw) as ConversationState) : null;
  }

  async set(waId: string, state: ConversationState): Promise<void> {
    await this.redis.set(
      this.key(waId),
      JSON.stringify(state),
      'EX',
      this.config.get('WHATSAPP_SESSION_TTL_SECONDS'),
    );
  }

  async clear(waId: string): Promise<void> {
    await this.redis.del(this.key(waId));
  }

  /** Per-user processing lock; false when another worker is handling this user's message. */
  async lock(waId: string, token: string): Promise<boolean> {
    return (await this.redis.set(`wa:lock:${waId}`, token, 'PX', 30_000, 'NX')) === 'OK';
  }

  async unlock(waId: string, token: string): Promise<void> {
    // Only release our own lock.
    await this.redis.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
      1,
      `wa:lock:${waId}`,
      token,
    );
  }
}
