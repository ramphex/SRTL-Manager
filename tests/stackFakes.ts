import { StackHelperError, type StackHelper } from "../src/server/lib/stackHelper";
import type { StackAction, StackCandidate, StackCandidates, StackDefinition, StackDefinitionInput, StackHelperStatus, StackHelperUpdateResult, StackList, StackLogs, StackOperationSummary, StackRecord, StackState, StackStats } from "../src/shared/stacks";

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
  stacks?: StackDefinitionInput[];
  revision?: string;
  version?: string;
}

/** The ID the fake helper gives a stack's project or unit: the real helper hashes the Compose folder. */
export function fakeSource(stack: Pick<StackRecord, "name" | "kind">): string {
  return stack.kind === "systemd" ? `systemd:${stack.name}.mount` : `compose:${Buffer.from(stack.name).toString("hex").padEnd(16, "0").slice(0, 16)}`;
}

export function fakeDefinition(stack: StackRecord): StackDefinition {
  return {
    name: stack.name,
    label: stack.label,
    source: fakeSource(stack),
    kind: stack.kind,
    target: stack.kind === "systemd" ? `${stack.name}.mount` : `/srv/stacks/${stack.name}`,
    project: stack.kind === "compose" ? stack.name : null,
    self: stack.self,
    gate: stack.gate,
    srtlDepends: stack.srtlDepends,
    downAll: stack.downAll,
    health: "healthy",
    url: null,
    mounts: []
  };
}

/** An in-memory stand-in for srtl-stack-helper: records calls and lets a test set its answers. */
export class FakeStackHelper implements StackHelper {
  calls: FakeHelperCall[] = [];
  stacks: StackRecord[];
  operation_: StackOperationSummary | null = null;
  failWith: StackHelperError | null = null;
  autostart = true;
  holdNext = false;
  helperVersion = "2.1.0";
  protocol = 2;
  workerSecret: "full" | "status" | null = null;
  /** Projects and units the fake finds on the host besides the ones already in the list. */
  extraCandidates: StackCandidate[] = [
    { id: "compose:6e65770000000000", kind: "compose", project: "new", target: "/srv/stacks/new", running: 1, total: 1, state: null, usedBy: null },
    { id: "systemd:mnt-backup.mount", kind: "systemd", project: null, target: "mnt-backup.mount", running: null, total: null, state: "active", usedBy: null }
  ];
  definitions: StackDefinition[] | null = null;
  revision = 1;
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
      helperVersion: this.helperVersion,
      protocol: this.protocol,
      docker: true,
      stacks: this.stacks.map((stack) => ({ ...stack })),
      updatesCheckedAt: null,
      checkedAt: new Date().toISOString(),
      operation: this.operation_?.state === "running" ? this.operation_ : null,
      boot: { autostart: this.autostart, holdNextBoot: this.holdNext },
      workerSecret: this.workerSecret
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

  private revisionText(): string {
    return String(this.revision).padStart(16, "0");
  }

  private currentDefinitions(): StackDefinition[] {
    return this.definitions ?? this.stacks.map(fakeDefinition);
  }

  async listStacks(): Promise<StackList> {
    this.calls.push({ action: "list-stacks" });
    if (this.failWith) throw this.failWith;
    return { revision: this.revisionText(), stacks: this.currentDefinitions(), importedFrom: null, importedAt: null, savedAt: null, problem: null, limits: { stacks: 40, mountChecks: 8 } };
  }

  async stackCandidates(): Promise<StackCandidates> {
    this.calls.push({ action: "stack-candidates" });
    if (this.failWith) throw this.failWith;
    const listed = this.currentDefinitions().map((stack) => ({ id: stack.source, kind: stack.kind, project: stack.project, target: stack.target, running: stack.kind === "compose" ? 1 : null, total: stack.kind === "compose" ? 1 : null, state: stack.kind === "systemd" ? "active" : null, usedBy: stack.name }));
    return { docker: true, systemd: true, allowedRoots: [], candidates: [...listed, ...this.extraCandidates], checkedAt: new Date().toISOString() };
  }

  async saveStacks(stacks: StackDefinitionInput[], revision: string): Promise<StackList> {
    this.calls.push({ action: "save-stacks", stacks, revision });
    if (this.failWith) throw this.failWith;
    if (revision !== this.revisionText()) throw new StackHelperError("rejected", "The stack list changed since it was read. Reload it and make the change again.", "conflict");
    const known = new Map<string, { kind: StackDefinition["kind"]; target: string; project: string | null }>([
      ...this.currentDefinitions().map((stack) => [stack.source, stack] as const),
      ...this.extraCandidates.map((candidate) => [candidate.id, candidate] as const)
    ]);
    const saved: StackDefinition[] = [];
    for (const stack of stacks) {
      const found = known.get(stack.source);
      if (!found) throw new StackHelperError("rejected", "That project or unit is not on this host, or may not be managed here.", "unknown_source");
      const kind = found.kind;
      saved.push({ ...stack, kind, target: found.target, project: found.project });
    }
    if (saved.filter((stack) => stack.self).length !== 1) throw new StackHelperError("rejected", "Mark exactly one stack as the one SRTL runs in.", "bad_request");
    this.definitions = saved;
    this.revision += 1;
    return this.listStacks();
  }

  /** The helper version a helper-update installs; null answers "not published". */
  releaseHelperVersion: string | null = "9.0.0";

  async updateHelper(appVersion: string): Promise<StackHelperUpdateResult> {
    this.calls.push({ action: "helper-update", version: appVersion });
    if (this.failWith) throw this.failWith;
    if (this.releaseHelperVersion === null) throw new StackHelperError("rejected", `https://example.invalid/download/v${appVersion}/SHA256SUMS is not published.`, "not_published");
    const from = this.helperVersion;
    this.helperVersion = this.releaseHelperVersion;
    return { from, to: this.releaseHelperVersion, protocol: 2, updated: from !== this.releaseHelperVersion, restarting: from !== this.releaseHelperVersion };
  }

  /** Calls that change something on the host. */
  changes(): FakeHelperCall[] {
    return this.calls.filter((call) => !["status", "operation", "logs", "stats", "list-stacks", "stack-candidates"].includes(call.action));
  }
}
