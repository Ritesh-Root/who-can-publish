import { encodeName, isValidName } from '../core/validate.ts';
import { publishRows } from '../core/history.ts';
import type { Store } from './store.ts';

const REGISTRY = 'https://registry.npmjs.org/';
const TIMEOUT_MS = 30_000;

// Reads at most maxBytes; returns null (and cancels the stream) once over the limit.
async function readLimited(res: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createBackfill(opts: {
  store: Store;
  fetch?: typeof fetch;
  userAgent: string;
  concurrency?: number;
  maxBytes?: number;
  rememberLimit?: number;
}): { enqueue(names: string[]): void; inFlight(): number; idle(): Promise<void> } {
  const { store, userAgent } = opts;
  const doFetch = opts.fetch ?? fetch;
  const concurrency = opts.concurrency ?? 2;
  const maxBytes = opts.maxBytes ?? 50 * 1024 * 1024;

  const rememberLimit = opts.rememberLimit ?? 100_000;

  const pending = new Set<string>(); // queued or running
  const finished = new Set<string>(); // saved or marked unavailable; Set keeps insertion order, oldest evicted first
  const queue: string[] = [];
  let running = 0;
  let waiters: (() => void)[] = [];

  // Errors are swallowed on purpose: package names must never reach logs.
  async function work(name: string): Promise<void> {
    try {
      const res = await doFetch(REGISTRY + encodeName(name), {
        headers: { 'user-agent': userAgent, accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        await store.markUnavailable(name);
        return;
      }
      const text = await readLimited(res, maxBytes);
      if (text === null) {
        await store.markUnavailable(name);
        return;
      }
      const rows = publishRows(JSON.parse(text)).filter((r) => r.name === name);
      await store.saveHistory(name, rows);
    } catch {
      await store.markUnavailable(name).catch(() => {});
    }
  }

  function pump(): void {
    while (running < concurrency && queue.length > 0) {
      const name = queue.shift()!;
      running++;
      void work(name).finally(() => {
        running--;
        pending.delete(name);
        finished.add(name);
        if (finished.size > rememberLimit) finished.delete(finished.values().next().value!);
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
        if (!isValidName(name) || pending.has(name) || finished.has(name)) continue;
        pending.add(name);
        queue.push(name);
      }
      pump();
    },
    inFlight: () => running,
    idle: () => (running === 0 && queue.length === 0 ? Promise.resolve() : new Promise<void>((r) => waiters.push(r))),
  };
}
