/** Shared across requests; only for anonymous, published CMS reads (never drafts or user-specific data). */
export const PUBLIC_CONTENT_TAG = 'public-cms-content';
/** Upper bound for writes that bypass the REST route, such as CLI Local API scripts or SQL repair. */
export const PUBLIC_CONTENT_TTL_SECONDS = 300;
const CONTENT_COLLECTIONS = new Set(['articles', 'media', 'categories', 'sections', 'authors', 'sources']);

type Slot = { value?: unknown; fresh: number; generation: number; loading?: Promise<unknown>; loadingGeneration?: number };
type Store = { generation: number; slots: Map<string, Slot> };

/** Process-wide (globalThis) so API-route invalidations reach the page bundles' copy of this module. */
function store(): Store {
  const key = Symbol.for('kingdomsaudi.public-cms-cache');
  const holder = globalThis as typeof globalThis & { [key: symbol]: Store | undefined };
  return (holder[key] ??= { generation: 0, slots: new Map() });
}

/** Cached values are shared between requests, so they are made immutable. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

/**
 * In-memory cache for published CMS reads. Next's data cache refuses items over 2 MB, and the
 * published article set exceeded that, so every request re-read the whole CMS. This cache has no
 * size limit and is per process (the service runs one instance; see AGENTS.md).
 * - Concurrent misses share one database read (single flight).
 * - After the TTL the last value is served while one background read refreshes it.
 * - invalidatePublicContent() drops values immediately: the next request waits for fresh data.
 * - Failed reads are never cached; with no usable value the error reaches the caller.
 */
export function publicCache<T>(read: () => Promise<T>, key: string, ttlSeconds = PUBLIC_CONTENT_TTL_SECONDS): () => Promise<T> {
  const load = (slot: Slot, generation: number): Promise<T> => {
    if (slot.loading && slot.loadingGeneration === generation) return slot.loading as Promise<T>;
    const loading = read().then((value) => {
      if (store().generation === generation) Object.assign(slot, { value: deepFreeze(value), fresh: Date.now() + ttlSeconds * 1000, generation });
      return value;
    }).finally(() => { if (slot.loading === loading) { slot.loading = undefined; slot.loadingGeneration = undefined; } });
    slot.loading = loading;
    slot.loadingGeneration = generation;
    return loading;
  };
  return async () => {
    const { generation, slots } = store();
    let slot = slots.get(key);
    if (!slot) slots.set(key, (slot = { fresh: 0, generation: -1 }));
    if (slot.generation === generation && 'value' in slot) {
      if (Date.now() >= slot.fresh) void load(slot, generation).catch(() => undefined);
      return slot.value as T;
    }
    return load(slot, generation);
  };
}

/** Payload treats POST + X-(Payload-)HTTP-Method-Override: GET as a read (admin relationship/list queries). */
export function effectiveMethod(method: string, request: Pick<Request, 'headers'>): string {
  const override = request.headers.get('X-Payload-HTTP-Method-Override') ?? request.headers.get('X-HTTP-Method-Override');
  return method === 'POST' && override === 'GET' ? 'GET' : method;
}

/** Runs after Payload has committed the REST operation. Denied requests changed nothing. */
export function invalidatesPublicContent(method: string, collection: string | undefined, status: number): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method) && status !== 401 && status !== 403
    && collection !== undefined && CONTENT_COLLECTIONS.has(collection);
}

export function invalidatePublicContent(): void {
  const cache = store();
  cache.generation += 1;
  cache.slots.clear();
}
