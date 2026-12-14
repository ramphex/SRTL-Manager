import { StackHelperError, type StackHelper } from "../src/server/lib/stackHelper";
import type { StackAction, StackHelperStatus, StackLogs, StackOperationSummary, StackRecord, StackState, StackStats } from "../src/shared/stacks";

export function fakeStack(name: string, overrides: Partial<StackRecord> = {}): StackRecord {
  return {
    name,
    label: name.charAt(0).toUpperCase() + name.slice(1),
    kind: "compose",
    gate: false,
    srtlDepends: false,
    self: false,
    downAll: true,
    state: "up",
    problem: null,
    containers: [],
    ...overrides
  };
}

export interface FakeHelperCall {
  action: string;
  stack?: string;
  value?: boolean;
  container?: string | null;
  lines?: number;
}

/** An in-memory stand-in for srtl-stack-helper: records calls and lets a test set its answers. */
export class FakeStackHelper implements StackHelper {
  calls: FakeHelperCall[] = [];
  stacks: StackRecord[];
  operation_: StackOperationSummary | null = null;
  failWith: StackHelperError | null = null;
  autostart = true;
  holdNext = false;
  private nextId = 1;
  /** Called when act() is asked, so a test can look at SRTL's state at that moment. */
  onAct: ((action: string, stack: string | null) => Promise<void> | void) | null = null;

  constructor(stacks: StackRecord[]) {
    this.stacks = stacks;
  }

  setState(name: string, state: StackState): void {
    const stack = this.stacks.find((item) => item.name === name);
    if (stack) stack.state = state;
  }

  async status(): Promise<StackHelperStatus> {
    this.calls.push({ action: "status" });
    if (this.failWith) throw this.failWith;
    return {
      helperVersion: "1",
      docker: true,
      stacks: this.stacks.map((stack) => ({ ...stack })),
      updatesCheckedAt: null,
      checkedAt: new Date().toISOString(),
      operation: this.operation_?.state === "running" ? this.operation_ : null,
      boot: { autostart: this.autostart, holdNextBoot: this.holdNext }
    };
  }

  async operation(id: string) {
    this.calls.push({ action: "operation" });
    if (!this.operation_ || this.operation_.id !== id) throw new StackHelperError("rejected", "No such operation", "not_found");
    return { ...this.operation_, lines: [{ at: new Date().toISOString(), text: "working" }], next: 1 };
  }

  /** Marks the running operation finished. */
  finish(state: "succeeded" | "failed" = "succeeded"): void {
    if (this.operation_) this.operation_ = { ...this.operation_, state, finishedAt: new Date().toISOString() };
  }

  private async begin(action: StackOperationSummary["action"], stack: string | null): Promise<StackOperationSummary> {
    this.calls.push({ action, ...(stack ? { stack } : {}) });
    if (this.failWith) throw this.failWith;
    if (this.operation_?.state === "running") throw new StackHelperError("rejected", "Another stack action is running", "busy");
    await this.onAct?.(action, stack);
    const id = String(this.nextId++).padStart(16, "0");
    this.operation_ = { id, action, stack, source: "srtl", state: "running", startedAt: new Date().toISOString() };
    return this.operation_;
  }

  act(action: StackAction, stack: string) {
    return this.begin(action, stack);
  }

  orderedStart() {
    return this.begin("up-all", null);
  }

  orderedStop() {
    return this.begin("down-all", null);
  }

  async checkUpdates() {
    this.calls.push({ action: "check-updates" });
    return { checkedAt: new Date().toISOString(), checked: 3 };
  }

  async setAutostart(value: boolean) {
    this.calls.push({ action: "set-autostart", value });
    this.autostart = value;
    return { autostart: this.autostart, holdNextBoot: this.holdNext };
  }

  async holdNextBoot(value: boolean) {
    this.calls.push({ action: "hold-next-boot", value });
    this.holdNext = value;
    return { autostart: this.autostart, holdNextBoot: this.holdNext };
  }

  async logs(stack: string, container: string | null, lines: number): Promise<StackLogs> {
    this.calls.push({ action: "logs", stack, container, lines });
    if (this.failWith) throw this.failWith;
    const record = this.stacks.find((item) => item.name === stack);
    if (!record) throw new StackHelperError("rejected", "No stack has that name.", "unknown_stack");
    const containers = record.containers.map((item) => item.name);
    const chosen = container ?? containers[0];
    if (!chosen) throw new StackHelperError("rejected", "This stack has no containers.", "not_found");
    if (!containers.includes(chosen)) throw new StackHelperError("rejected", "That stack has no container with that name.", "unknown_container");
    return { stack, container: chosen, containers, lines: [{ at: "2026-12-14T16:00:00.000Z", text: `${chosen} started` }], truncated: false, checkedAt: new Date().toISOString() };
  }

  async stats(): Promise<StackStats> {
    this.calls.push({ action: "stats" });
    if (this.failWith) throw this.failWith;
    return {
      checkedAt: new Date().toISOString(),
      docker: true,
      host: { memoryTotalBytes: 16 * 1024 ** 3, memoryUsedBytes: 6 * 1024 ** 3, swapTotalBytes: 4 * 1024 ** 3, swapUsedBytes: 0 },
      stacks: this.stacks.map((stack) => ({ name: stack.name, cpuPercent: 1, memoryBytes: 1024 ** 2, memoryLimitBytes: null, containers: [] }))
    };
  }

  /** Calls that change something on the host. */
  changes(): FakeHelperCall[] {
    return this.calls.filter((call) => !["status", "operation", "logs", "stats"].includes(call.action));
  }
}
