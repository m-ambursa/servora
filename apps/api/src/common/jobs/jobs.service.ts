import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { type Job, Queue, UnrecoverableError, Worker } from 'bullmq';
import { AppConfig } from '../config/app-config.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DEAD_LETTER_QUEUE, JobRegistry, QUEUE_NAMES, type QueueName } from './job-registry.js';

interface JobData {
  topic: string;
  payload: Record<string, unknown>;
  outboxId?: string;
}

interface DeadLetterData extends JobData {
  queue: QueueName;
  originalJobId?: string;
  error: string;
  attemptsMade: number;
  failedAt: string;
}

interface Schedule {
  id: string;
  topic: string;
  everyMs: number;
}

interface OutboxRow {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
}

/**
 * Owns BullMQ queues and workers, the outbox relay loop and repeatable schedules.
 * The API process only enqueues (via the outbox); `src/worker.ts` calls `startWorkers()`.
 */
@Injectable()
export class JobsService implements OnApplicationShutdown {
  private readonly logger = new Logger(JobsService.name);
  private readonly queues = new Map<string, Queue>();
  private readonly workers: Worker[] = [];
  private readonly schedules: Schedule[] = [];
  private relayTimer: NodeJS.Timeout | undefined;
  private relaying = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: JobRegistry,
    private readonly config: AppConfig,
  ) {}

  private get connection() {
    return { url: this.config.get('REDIS_URL'), maxRetriesPerRequest: null };
  }

  private get prefix() {
    return `${this.config.get('REDIS_KEY_PREFIX')}bull`;
  }

  queue(name: QueueName | typeof DEAD_LETTER_QUEUE): Queue {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: this.connection, prefix: this.prefix });
      this.queues.set(name, q);
    }
    return q;
  }

  /** Repeatable job (sweeper, invariant checks). Registered by modules; started with the workers. */
  registerSchedule(schedule: Schedule): void {
    this.registry.require(schedule.topic);
    this.schedules.push(schedule);
  }

  // ── Outbox relay ──

  /** Moves due outbox rows to BullMQ. Safe to run concurrently (SKIP LOCKED). Returns rows relayed. */
  async relayOnce(limit = 100): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<OutboxRow[]>`
        SELECT id, topic, payload FROM outbox_events
        WHERE published_at IS NULL AND available_at <= now()
        ORDER BY available_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED`;
      const published: string[] = [];
      for (const row of rows) {
        const job = this.registry.get(row.topic);
        if (!job) {
          // An event nobody consumes (yet): mark it so it does not block the relay.
          await tx.outboxEvent.update({
            where: { id: row.id },
            data: { publishedAt: new Date(), lastError: 'no handler registered' },
          });
          continue;
        }
        try {
          await this.queue(job.queue).add(
            row.topic,
            { topic: row.topic, payload: row.payload, outboxId: row.id } satisfies JobData,
            {
              // Deterministic id: a relay that crashes after enqueue but before commit re-adds the same job (deduplicated).
              jobId: `ob-${row.id}`,
              attempts: job.attempts,
              backoff: { type: 'exponential', delay: job.backoffMs },
              removeOnComplete: { age: 86_400, count: 5_000 },
              removeOnFail: { age: 7 * 86_400 },
            },
          );
          published.push(row.id);
        } catch (err) {
          await tx.outboxEvent.update({
            where: { id: row.id },
            data: { attempts: { increment: 1 }, lastError: String(err).slice(0, 500) },
          });
        }
      }
      if (published.length > 0) {
        await tx.outboxEvent.updateMany({
          where: { id: { in: published } },
          data: { publishedAt: new Date(), attempts: { increment: 1 } },
        });
      }
      return rows.length;
    });
  }

  /**
   * Test/maintenance helper: runs due outbox events synchronously through their handlers, without
   * BullMQ, until none remain. `asOf` lets tests fire scheduled (future) events deterministically.
   */
  async drainInline(opts: { asOf?: Date; maxRounds?: number } = {}): Promise<number> {
    let processed = 0;
    for (let round = 0; round < (opts.maxRounds ?? 50); round += 1) {
      const rows = await this.prisma.outboxEvent.findMany({
        where: { publishedAt: null, availableAt: { lte: opts.asOf ?? new Date() } },
        orderBy: [{ availableAt: 'asc' }, { createdAt: 'asc' }],
        take: 100,
      });
      if (rows.length === 0) return processed;
      for (const row of rows) {
        const claimed = await this.prisma.outboxEvent.updateMany({
          where: { id: row.id, publishedAt: null },
          data: { publishedAt: new Date(), attempts: { increment: 1 } },
        });
        if (claimed.count !== 1) continue;
        const job = this.registry.get(row.topic);
        if (job) await job.handler(row.payload, { attempt: 1, maxAttempts: job.attempts });
        processed += 1;
      }
    }
    return processed;
  }

  // ── Workers ──

  async startWorkers(opts: { concurrency?: number; relay?: boolean } = {}): Promise<void> {
    for (const name of QUEUE_NAMES) {
      const worker = new Worker<JobData>(name, (job) => this.process(job), {
        connection: this.connection,
        prefix: this.prefix,
        concurrency: opts.concurrency ?? 5,
      });
      worker.on('failed', (job, err) => {
        if (job) void this.onFailed(name, job, err);
      });
      worker.on('error', (err) => this.logger.error({ err, queue: name }, 'Worker error'));
      this.workers.push(worker);
    }
    for (const s of this.schedules) {
      const job = this.registry.require(s.topic);
      await this.queue(job.queue).upsertJobScheduler(
        s.id,
        { every: s.everyMs },
        { name: s.topic, data: { topic: s.topic, payload: {} } satisfies JobData },
      );
    }
    if (opts.relay ?? true) this.startRelay();
    this.logger.log(`Workers started for queues: ${QUEUE_NAMES.join(', ')}`);
  }

  startRelay(): void {
    if (this.relayTimer) return;
    this.relayTimer = setInterval(() => {
      if (this.relaying) return;
      this.relaying = true;
      this.relayOnce()
        .catch((err: unknown) => this.logger.error({ err }, 'Outbox relay failed'))
        .finally(() => {
          this.relaying = false;
        });
    }, this.config.get('OUTBOX_POLL_MS'));
  }

  private async process(job: Job<JobData>): Promise<void> {
    const def = this.registry.get(job.data.topic);
    if (!def) throw new UnrecoverableError(`No handler for topic ${job.data.topic}`);
    await def.handler(job.data.payload, {
      attempt: job.attemptsMade + 1,
      maxAttempts: job.opts.attempts ?? 1,
    });
  }

  private async onFailed(queue: QueueName, job: Job<JobData>, err: Error): Promise<void> {
    const exhausted =
      job.attemptsMade >= (job.opts.attempts ?? 1) || err instanceof UnrecoverableError;
    if (!exhausted) return;
    try {
      await this.queue(DEAD_LETTER_QUEUE).add(
        job.data.topic,
        {
          ...job.data,
          queue,
          originalJobId: job.id,
          error: err.message.slice(0, 1000),
          attemptsMade: job.attemptsMade,
          failedAt: new Date().toISOString(),
        } satisfies DeadLetterData,
        { removeOnComplete: true, removeOnFail: false },
      );
      this.logger.error(
        { topic: job.data.topic, jobId: job.id, err },
        'Job exhausted; moved to dead-letter',
      );
      await this.registry.get(job.data.topic)?.onExhausted?.(job.data.payload, err);
    } catch (e) {
      this.logger.error({ err: e, jobId: job.id }, 'Failed to dead-letter job');
    }
  }

  // ── Admin ──

  async queueStats() {
    const names = [...QUEUE_NAMES, DEAD_LETTER_QUEUE] as const;
    const stats = await Promise.all(
      names.map(async (name) => ({
        name,
        counts: await this.queue(name).getJobCounts(
          'waiting',
          'active',
          'delayed',
          'completed',
          'failed',
        ),
      })),
    );
    const outboxPending = await this.prisma.outboxEvent.count({ where: { publishedAt: null } });
    return { queues: stats, outboxPending };
  }

  async deadLetters(start = 0, end = 49) {
    const jobs = await this.queue(DEAD_LETTER_QUEUE).getJobs(['waiting', 'delayed'], start, end);
    return jobs.map((j) => {
      const d = j.data as DeadLetterData;
      return {
        id: j.id,
        topic: d.topic,
        queue: d.queue,
        error: d.error,
        attemptsMade: d.attemptsMade,
        failedAt: d.failedAt,
        payload: d.payload,
      };
    });
  }

  /** Re-enqueues a dead-lettered job on its original queue and removes it from the DLQ. */
  async retryDeadLetter(id: string): Promise<boolean> {
    const dlq = this.queue(DEAD_LETTER_QUEUE);
    const job = await dlq.getJob(id);
    if (!job) return false;
    const d = job.data as DeadLetterData;
    const def = this.registry.require(d.topic);
    await this.queue(d.queue).add(
      d.topic,
      { topic: d.topic, payload: d.payload, outboxId: d.outboxId } satisfies JobData,
      {
        attempts: def.attempts,
        backoff: { type: 'exponential', delay: def.backoffMs },
        removeOnComplete: { age: 86_400, count: 5_000 },
        removeOnFail: { age: 7 * 86_400 },
      },
    );
    await job.remove();
    return true;
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.relayTimer) clearInterval(this.relayTimer);
    this.relayTimer = undefined;
    await Promise.allSettled(this.workers.map((w) => w.close()));
    await Promise.allSettled([...this.queues.values()].map((q) => q.close()));
    this.workers.length = 0;
    this.queues.clear();
  }
}
