import { encodeName, isValidName } from '../core/validate.ts';
import { publishRows } from '../core/history.ts';
import type { Store } from './store.ts';

const REGISTRY = 'https://registry.npmjs.org/';
const TIMEOUT_MS = 30_000;
const MAX_QUEUE = 10_000;

// Reads at most maxBytes; returns null (and cancels the stream) once over the limit.
async function readLimited(res: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

export function createBackfill(opts: {
  store: Store;
  fetch?: typeof fetch;
  userAgent: string;
  concurrency?: number;
  maxBytes?: number;
  rememberLimit?: number;
  refetchAfterMs?: number;
  now?: () => number;
}): { enqueue(names: string[]): void; inFlight(): number; idle(): Promise<void> } {
  const { store, userAgent } = opts;
  const doFetch = opts.fetch ?? fetch;
  const concurrency = opts.concurrency ?? 2;
  const maxBytes = opts.maxBytes ?? 50 * 1024 * 1024;

  const rememberLimit = opts.rememberLimit ?? 100_000;
  const refetchAfterMs = opts.refetchAfterMs ?? 600_000;
  const now = opts.now ?? Date.now;

  const pending = new Set<string>(); // queued or running
  // Name -> finish time, oldest first (Map keeps insertion order). Holds saved, 404d and over-limit names.
  const finished = new Map<string, number>();
  const queue: string[] = [];
  let running = 0;
  let waiters: (() => void)[] = [];

  // Resolves true when the name is settled (remember it), false when the failure is transient (retry later).
  // Errors are swallowed on purpose: package names must never reach logs.
  async function work(name: string): Promise<boolean> {
    try {
      const res = await doFetch(REGISTRY + encodeName(name), {
        headers: { 'user-agent': userAgent, accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'error',
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return res.status === 404; // 404 is remembered in memory only; 429/5xx etc. retry
      }
      const text = await readLimited(res, maxBytes);
      if (text === null) {
        await store.markUnavailable(name);
        return true;
      }
      const rows = publishRows(JSON.parse(text)).filter((r) => r.name === name);
      await store.saveHistory(name, rows);
      return true;
    } catch {
      return false;
    }
  }

  function pump(): void {
    while (running < concurrency && queue.length > 0) {
      const name = queue.shift()!;
      running++;
      void work(name).then((settled) => {
        running--;
        pending.delete(name);
        if (settled) {
          finished.delete(name);
          finished.set(name, now());
          if (finished.size > rememberLimit) finished.delete(finished.keys().next().value!);
        }
        pump();
      });
    }
    if (running === 0 && queue.length === 0) {
      const done = waiters;
      waiters = [];
      for (const w of done) w();
    }
  }

  return {
    enqueue(names) {
      for (const name of names) {
        if (!isValidName(name) || pending.has(name)) continue;
        const at = finished.get(name);
        if (at !== undefined && now() - at < refetchAfterMs) continue;
        if (queue.length >= MAX_QUEUE) continue;
        pending.add(name);
        queue.push(name);
      }
      pump();
    },
    inFlight: () => running,
    idle: () => (running === 0 && queue.length === 0 ? Promise.resolve() : new Promise<void>((r) => waiters.push(r))),
  };
}
