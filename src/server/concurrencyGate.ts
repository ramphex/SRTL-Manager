export interface ConcurrencyGateOptions {
  /** Slots one key may hold at once. Defaults to every slot. */
  perKey?: number;
  /** Requests that may wait for a slot at once. Defaults to none. */
  maxWaiting?: number;
  /** Waiting requests one key may have. Defaults to `maxWaiting`. */
  maxWaitingPerKey?: number;
  /** How long a request waits for a slot before it is refused. */
  waitMs?: number;
}

interface Waiter {
  key: string;
  start: () => void;
}

/**
 * Caps how much of one kind of expensive work runs at once. A key (a client or an account) can be held to fewer
 * slots than there are, so one of them cannot take them all. A request that finds no free slot waits a bounded time
 * in a bounded queue, and is refused only after that.
 */
export class ConcurrencyGate {
  private active = 0;
  private readonly activeByKey = new Map<string, number>();
  private waiting: Waiter[] = [];
  private readonly perKey: number;
  private readonly maxWaiting: number;
  private readonly maxWaitingPerKey: number;
  private readonly waitMs: number;

  constructor(readonly slots: number, options: ConcurrencyGateOptions = {}) {
    this.perKey = options.perKey ?? slots;
    this.maxWaiting = options.maxWaiting ?? 0;
    this.maxWaitingPerKey = options.maxWaitingPerKey ?? this.maxWaiting;
    this.waitMs = options.waitMs ?? 0;
  }

  get inUse(): number {
    return this.active;
  }

  get waitingCount(): number {
    return this.waiting.length;
  }

  /** Returns a release function, or null when the key has no free slot right now. */
  tryAcquire(key = ""): (() => void) | null {
    const held = this.activeByKey.get(key) ?? 0;
    if (this.active >= this.slots || held >= this.perKey) return null;
    this.active += 1;
    this.activeByKey.set(key, held + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      const left = (this.activeByKey.get(key) ?? 1) - 1;
      if (left > 0) this.activeByKey.set(key, left);
      else this.activeByKey.delete(key);
      this.startWaiting();
    };
  }

  /** Like {@link tryAcquire}, but waits its turn. Null means the queue is full, the wait ran out, or `signal` aborted it. */
  async acquire(key = "", signal?: AbortSignal): Promise<(() => void) | null> {
    if (signal?.aborted) return null;
    const free = this.tryAcquire(key);
    if (free) return free;
    if (this.waiting.length >= this.maxWaiting || this.waiting.filter((waiter) => waiter.key === key).length >= this.maxWaitingPerKey) return null;
    return new Promise((resolve) => {
      const finish = (release: (() => void) | null) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", leave);
        this.waiting = this.waiting.filter((other) => other !== waiter);
        resolve(release);
      };
      const leave = () => finish(null);
      const waiter: Waiter = {
        key,
        start: () => {
          const release = this.tryAcquire(key);
          if (release) finish(release);
        }
      };
      const timer = setTimeout(leave, this.waitMs);
      signal?.addEventListener("abort", leave);
      this.waiting.push(waiter);
    });
  }

  /** Hands free slots to the longest waiting requests whose key may have one. */
  private startWaiting(): void {
    for (const waiter of [...this.waiting]) {
      if (this.active >= this.slots) return;
      waiter.start();
    }
  }
}
