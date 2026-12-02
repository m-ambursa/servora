import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContextData {
  correlationId: string;
  ip?: string;
  userAgent?: string;
  actorId?: string;
}

const storage = new AsyncLocalStorage<RequestContextData>();

/** Per-request context (correlation id, client info, actor) propagated via AsyncLocalStorage. */
export const RequestContext = {
  run<T>(data: RequestContextData, fn: () => T): T {
    return storage.run(data, fn);
  },
  get(): RequestContextData | undefined {
    return storage.getStore();
  },
  setActor(actorId: string): void {
    const store = storage.getStore();
    if (store) store.actorId = actorId;
  },
};
