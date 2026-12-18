import type { Terminal } from '@xterm/xterm';
import { loadWebglRenderer } from './loadWebglRenderer';
import {
  bumpRendererActivity,
  registerLiveWebglCounter,
} from '../../lib/diagnostics/rendererHealthCounters';

export const MAX_ACTIVE_WEBGL_CONTEXTS = 12;

interface PoolEntry {
  term: Terminal;
  /** Disposes the WebglAddon (idempotent — no-op after context loss). */
  detachRenderer: () => void;
}

export class WebglRendererPool {
  private entries = new Map<string, PoolEntry>();
  /** Insertion-ordered map doubles as the LRU list: first key = oldest. */
  private lru: string[] = [];

  constructor(private readonly maxActive: number = MAX_ACTIVE_WEBGL_CONTEXTS) {}

  /** Attach/promote `key`. Evicts the least-recently-used entry over budget. */
  activate(key: string, term: Terminal): void {
    // Promotion path: already holding this key — just bump it to MRU.
    if (this.entries.has(key)) {
      this.touch(key);
      return;
    }
    // Insertion path: make room FIRST (while at capacity, not over it),
    // then claim the MRU slot so the new entry can't evict itself.
    while (this.entries.size >= this.maxActive) {
      const evict = this.lru[0];
      if (evict === undefined) break;
      // Issue #2833 — an eviction is a GPU context being taken away from a
      // terminal that had one, so it is worth counting separately from an
      // ordinary release: a rising eviction count is the signature of more
      // visible terminals than the pool can serve.
      bumpRendererActivity('webgl_eviction');
      this.release(evict);
    }
    this.touch(key);
    const entry: PoolEntry = { term, detachRenderer: () => {} };
    entry.detachRenderer = loadWebglRenderer(term, () => this.dropLost(key, entry));
    this.entries.set(key, entry);
  }

  deprioritize(key: string): void {
    if (!this.entries.has(key)) return;
    this.lru = this.lru.filter((k) => k !== key);
    this.lru.unshift(key);
  }

  /** Drop `key` from the pool, disposing its WebGL addon if still held. */
  release(key: string): void {
    this.lru = this.lru.filter((k) => k !== key);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    try {
      entry.detachRenderer();
    } catch {
      // addon already gone (context loss) — ignore
    }
  }

  releaseAll(): void {
    for (const key of [...this.lru]) {
      this.release(key);
    }
  }

  size(): number {
    return this.entries.size;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  private touch(key: string): void {
    this.lru = this.lru.filter((k) => k !== key);
    this.lru.push(key);
  }

  private dropLost(key: string, entry: PoolEntry): void {
    if (this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    this.lru = this.lru.filter((k) => k !== key);
  }
}

/**
 * Process-wide singleton so the cap spans BOTH terminal registries —
 * the GPU sees one Chromium context budget regardless of which registry
 * a pane belongs to.
 */
export const terminalWebglPool = new WebglRendererPool();

// Issue #2833 — the renderer health line reports the live WebGL renderer
// count as a page-size gauge. Only the process-wide pool is registered: a
// test's private pool is not part of the running app's page size.
registerLiveWebglCounter('webgl', () => terminalWebglPool.size());

if (import.meta.env.DEV && typeof window !== 'undefined') {
  (window as unknown as { __terminalWebglPool?: WebglRendererPool }).__terminalWebglPool = terminalWebglPool;
}
