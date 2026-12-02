// Page-side handle to the engine worker.
export interface CallOptions {
  onEvent?: (data: any) => void;
  /** Called when the worker needs a fresh direct URL (expired or rejected link). */
  refreshUrl?: () => Promise<string>;
}

export class EngineClient {
  private worker = new Worker(new URL('./engine.worker.ts', import.meta.url), { type: 'module' });
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; opts: CallOptions }>();

  constructor() {
    this.worker.onmessage = async e => {
      const m = e.data;
      const p = this.pending.get(m.id);
      if (m.type === 'event') {
        if (m.kind === 'refresh-url') {
          let url = '';
          try { url = p?.opts.refreshUrl ? await p.opts.refreshUrl() : ''; } catch { /* worker retries with backoff */ }
          this.worker.postMessage({ type: 'refresh-url-reply', rid: m.rid, url });
          return;
        }
        p?.opts.onEvent?.(m);
        return;
      }
      if (!p) return;
      this.pending.delete(m.id);
      m.ok ? p.resolve(m.result) : p.reject(new Error(m.error));
    };
  }

  call<T = any>(cmd: string, args: unknown = {}, opts: CallOptions = {}): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, opts });
      this.worker.postMessage({ id, cmd, args });
    });
  }
}
