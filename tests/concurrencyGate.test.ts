import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConcurrencyGate } from "../src/server/concurrencyGate";

describe("ConcurrencyGate", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("holds each key to its share and gives the rest to others", () => {
    const gate = new ConcurrencyGate(2, { perKey: 1 });
    const first = gate.tryAcquire("a");
    expect(first).not.toBeNull();
    expect(gate.tryAcquire("a")).toBeNull();
    expect(gate.tryAcquire("b")).not.toBeNull();
    expect(gate.tryAcquire("c")).toBeNull();
    first!();
    first!();
    expect(gate.inUse).toBe(1);
    expect(gate.tryAcquire("c")).not.toBeNull();
  });

  it("hands a free slot to the longest waiting request whose key may have it", async () => {
    const gate = new ConcurrencyGate(2, { perKey: 1, maxWaiting: 10, waitMs: 1_000 });
    const releaseA = (await gate.acquire("a"))!;
    const releaseB = (await gate.acquire("b"))!;
    const order: string[] = [];
    const wait = (key: string) => gate.acquire(key).then((release) => { order.push(key); return release!; });
    const secondA = wait("a");
    const c = wait("c");
    releaseB();
    await c;
    expect(order).toEqual(["c"]);
    releaseA();
    await secondA;
    expect(order).toEqual(["c", "a"]);
    expect(gate.waitingCount).toBe(0);
  });

  it("refuses at once when the queue is full, and after the wait otherwise", async () => {
    const gate = new ConcurrencyGate(1, { maxWaiting: 2, maxWaitingPerKey: 1, waitMs: 1_000 });
    const release = (await gate.acquire("a"))!;
    const waiting = gate.acquire("b");
    expect(await gate.acquire("b")).toBeNull();
    const other = gate.acquire("c");
    expect(await gate.acquire("d")).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await waiting).toBeNull();
    expect(await other).toBeNull();
    expect(gate.waitingCount).toBe(0);
    release();
    expect(gate.inUse).toBe(0);
  });

  it("gives up the place of a request that is aborted while it waits, and never one that already runs", async () => {
    const gate = new ConcurrencyGate(1, { maxWaiting: 3, waitMs: 1_000 });
    const running = new AbortController();
    const release = (await gate.acquire("a", running.signal))!;
    const left = new AbortController();
    const abandoned = gate.acquire("a", left.signal);
    const next = gate.acquire("a");
    left.abort();
    expect(await abandoned).toBeNull();
    expect(gate.waitingCount).toBe(1);
    running.abort();
    expect(gate.inUse).toBe(1);
    release();
    const releaseNext = (await next)!;
    expect(releaseNext).not.toBeNull();
    releaseNext();
    expect(await gate.acquire("a", left.signal)).toBeNull();
    expect(gate.inUse).toBe(0);
  });
});
