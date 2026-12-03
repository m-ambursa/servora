import { Injectable } from '@nestjs/common';

export const QUEUE_NAMES = [
  'payments',
  'fulfilment',
  'requery',
  'refunds',
  'maintenance',
  'notifications',
  'whatsapp',
  'documents',
] as const;
export type QueueName = (typeof QUEUE_NAMES)[number];
export const DEAD_LETTER_QUEUE = 'dead-letter';

export interface JobContext {
  /** 1-based attempt number. */
  attempt: number;
  maxAttempts: number;
}

export interface JobDefinition<P = unknown> {
  topic: string;
  queue: QueueName;
  handler: (payload: P, ctx: JobContext) => Promise<void>;
  attempts?: number;
  /** Base delay for exponential backoff. */
  backoffMs?: number;
  /** Called once when all attempts failed (after the job is copied to the dead-letter queue). */
  onExhausted?: (payload: P, error: Error) => Promise<void>;
}

export type RegisteredJob = Required<Omit<JobDefinition, 'onExhausted'>> &
  Pick<JobDefinition, 'onExhausted'>;

/**
 * Topic → handler registry. Feature modules register their handlers in `onModuleInit`; the outbox
 * relay, the BullMQ workers and the inline test runner all dispatch through here.
 */
@Injectable()
export class JobRegistry {
  private readonly jobs = new Map<string, RegisteredJob>();

  register<P>(def: JobDefinition<P>): void {
    if (this.jobs.has(def.topic)) throw new Error(`Job topic already registered: ${def.topic}`);
    const job: RegisteredJob = {
      attempts: 5,
      backoffMs: 2_000,
      ...(def as unknown as JobDefinition),
    };
    this.jobs.set(def.topic, job);
  }

  get(topic: string): RegisteredJob | undefined {
    return this.jobs.get(topic);
  }

  require(topic: string): RegisteredJob {
    const job = this.jobs.get(topic);
    if (!job) throw new Error(`No handler registered for job topic: ${topic}`);
    return job;
  }

  topics(): string[] {
    return [...this.jobs.keys()];
  }
}
