/**
 * requestCache.ts — lightweight in-flight promise deduplication and short-TTL
 * read cache for the Seorak web dashboard.
 *
 * Eliminates duplicate network bursts when sibling panels (Overview, Accounts
 * strip, Settings tabs, Ask ⌘K) mount together and request the same endpoint.
 *
 * Design guarantees:
 *   - Caller-side AbortSignals never abort a shared upstream fetch that another
 *     mounted component is awaiting; instead the awaiting caller rejects locally
 *     with AbortError while the shared fetch finishes cleanly.
 *   - Mutations call `invalidateCache(prefix)` so reads immediately reflect
 *     fresh writes.
 *   - Each cached entry records the `globalThis.fetch` reference active when it
 *     was populated, so unit tests that replace `globalThis.fetch` between runs
 *     never observe stale entries from a prior test.
 */

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  fetchRef: typeof globalThis.fetch | undefined;
}

interface InFlightEntry<T> {
  promise: Promise<T>;
  fetchRef: typeof globalThis.fetch | undefined;
}

const resolvedCache = new Map<string, CacheEntry<unknown>>();
const inFlightCache = new Map<string, InFlightEntry<unknown>>();

const MAX_CACHE_ENTRIES = 64;

function abortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function pruneResolvedIfFull(): void {
  if (resolvedCache.size < MAX_CACHE_ENTRIES) return;
  const now = Date.now();
  for (const [key, entry] of resolvedCache) {
    if (entry.expiresAt <= now) resolvedCache.delete(key);
  }
  while (resolvedCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = resolvedCache.keys().next().value;
    if (oldestKey === undefined) break;
    resolvedCache.delete(oldestKey);
  }
}

export interface CachedFetchOptions {
  /** Short TTL in milliseconds for reusing a settled response (default 0 = in-flight dedupe only). */
  ttlMs?: number;
  /** Caller-local abort signal (cancels the caller's await without killing sibling callers). */
  signal?: AbortSignal;
  /** Optional predicate; when false, the settled result is NOT stored in the TTL cache. */
  shouldCache?: (value: unknown) => boolean;
}

/**
 * Deduplicate concurrent requests for `key` and optionally retain the settled
 * value for `ttlMs`.
 */
export function cachedRequest<T>(
  key: string,
  fetcher: () => Promise<T>,
  options: CachedFetchOptions = {},
): Promise<T> {
  const { ttlMs = 0, signal, shouldCache } = options;
  if (signal?.aborted) {
    return Promise.reject(abortError());
  }

  const currentFetch = typeof globalThis !== 'undefined' ? globalThis.fetch : undefined;

  if (ttlMs > 0) {
    const hit = resolvedCache.get(key) as CacheEntry<T> | undefined;
    if (hit && hit.fetchRef === currentFetch && hit.expiresAt > Date.now()) {
      return Promise.resolve(hit.value);
    }
    if (hit) resolvedCache.delete(key);
  }

  const existing = inFlightCache.get(key) as InFlightEntry<T> | undefined;
  if (existing && existing.fetchRef === currentFetch) {
    return awaitWithSignal(existing.promise, signal);
  }

  const promise = fetcher()
    .then((value) => {
      if (ttlMs > 0 && (!shouldCache || shouldCache(value))) {
        pruneResolvedIfFull();
        resolvedCache.set(key, {
          value,
          expiresAt: Date.now() + ttlMs,
          fetchRef: currentFetch,
        });
      }
      return value;
    })
    .finally(() => {
      const current = inFlightCache.get(key);
      if (current?.promise === promise) {
        inFlightCache.delete(key);
      }
    });

  inFlightCache.set(key, { promise, fetchRef: currentFetch });
  return awaitWithSignal(promise, signal);
}

/** Drop every cached and in-flight entry whose key starts with `prefix`. */
export function invalidateCache(prefix: string): void {
  for (const key of resolvedCache.keys()) {
    if (key.startsWith(prefix)) resolvedCache.delete(key);
  }
  for (const key of inFlightCache.keys()) {
    if (key.startsWith(prefix)) inFlightCache.delete(key);
  }
}

/** Clear all cached entries (e.g., on sign-out or plane switch). */
export function clearRequestCache(): void {
  resolvedCache.clear();
  inFlightCache.clear();
}
