import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpCircle, Boxes, CircleAlert, LoaderCircle, Play, Power, RefreshCw, RotateCcw, Square, TriangleAlert, X } from "lucide-react";
import type { StackAction, StackContainer, StackImpact, StackOperationPage, StackOperationSummary, StackRecord, StacksState, StackState } from "../shared/stacks";
import { stackOperationLabels } from "../shared/stacks";
import type { RequiredMountStatus } from "../shared/mounts";
import { api, request } from "./api";
import { Panel } from "./App";
import { formatDate, formatTime, useModalLifecycle, useUserPreferences } from "./appShared";
import { useAccess } from "./access";
import { NotAllowed } from "./notAllowed";

const stacksKey = ["stacks"] as const;

type PendingAction =
  | { kind: "stack"; action: StackAction; stack: StackRecord }
  | { kind: "ordered"; action: "up-all" | "down-all" }
  | { kind: "boot"; autostart?: boolean; holdNextBoot?: boolean };

const stateLabels: Record<StackState, string> = { up: "Up", starting: "Starting", partial: "Partly down", down: "Down", unknown: "Unknown" };
const stateTones: Record<StackState, string> = { up: "pill-completed", starting: "pill-running", partial: "pill-warning", down: "pill-failed", unknown: "pill-info" };
const actionVerbs: Record<StackAction, string> = { start: "Start", stop: "Stop", restart: "Restart", update: "Update" };

function containerStatus(container: StackContainer): { text: string; tone: string } {
  const running = container.status === "running" || container.status === "active";
  if (container.health === "unhealthy") return { text: "Unhealthy", tone: "pill-failed" };
  if (container.health === "starting") return { text: "Starting", tone: "pill-running" };
  if (running) return { text: container.health === "healthy" ? "Healthy" : "Running", tone: "pill-completed" };
  if (container.status === "exited" && container.exitCode === 0) return { text: "Done", tone: "pill-info" };
  return { text: container.status ? container.status.charAt(0).toUpperCase() + container.status.slice(1) : "Missing", tone: "pill-failed" };
}

function ImageCell({ container }: { container: StackContainer }) {
  if (!container.image) return <span className="stack-muted">-</span>;
  return (
    <span className="stack-image">
      <span className="backup-name">{container.image}</span>
      {container.newerImage ? <span className="pill pill-warning"><ArrowUpCircle size={13} />Newer image</span> : null}
    </span>
  );
}

/** SRTL's required mounts, each with a short up or down label. */
function MountList({ mounts, label }: { mounts: RequiredMountStatus[]; label: string }) {
  if (mounts.length === 0) return null;
  return (
    <ul className="stack-mounts" aria-label={label}>
      {mounts.map((mount) => (
        <li key={mount.path}>
          <span className="stack-mount-path">{mount.sentinel ? `${mount.path}/${mount.sentinel}` : mount.path}</span>
          <span className={`pill ${mount.up ? "pill-completed" : "pill-failed"}`}>{mount.up ? "Up" : mount.problem ?? "Down"}</span>
        </li>
      ))}
    </ul>
  );
}

function StackRow({ stack, mounts, busy, onAction }: { stack: StackRecord; mounts: RequiredMountStatus[]; busy: boolean; onAction: (action: StackAction, stack: StackRecord) => void }) {
  const newer = stack.containers.some((container) => container.newerImage);
  const actions: Array<{ action: StackAction; icon: typeof Play; show: boolean }> = [
    { action: "start", icon: Play, show: stack.state !== "up" },
    { action: "stop", icon: Square, show: !stack.self && stack.state !== "down" },
    { action: "restart", icon: RotateCcw, show: stack.state !== "down" },
    { action: "update", icon: ArrowUpCircle, show: stack.kind === "compose" }
  ];
  return (
    <tr>
      <td>
        <strong className="stack-name">{stack.label}</strong>
        <small>{[stack.kind === "systemd" ? "System service" : null, stack.gate ? "Starts first" : null, stack.self ? "Runs SRTL" : null, stack.srtlDepends || mounts.length > 0 ? "SRTL storage" : null].filter(Boolean).join(" · ")}</small>
        {stack.problem ? <small className="stack-problem">{stack.problem}</small> : null}
        <MountList mounts={mounts} label={`Mounts of ${stack.label}`} />
      </td>
      <td><span className={`pill ${stateTones[stack.state]}`}>{stateLabels[stack.state]}</span></td>
      <td>
        {stack.containers.length === 0 ? <span className="stack-muted">No containers</span> : (
          <ul className="stack-containers">
            {stack.containers.map((container) => {
              const status = containerStatus(container);
              return (
                <li key={container.name}>
                  <span className="stack-container-name">{container.service || container.name}</span>
                  <span className={`pill ${status.tone}`}>{status.text}</span>
                  <ImageCell container={container} />
                </li>
              );
            })}
          </ul>
        )}
      </td>
      <td>
        <div className="stack-actions">
          {actions.filter((item) => item.show).map((item) => (
            <button
              key={item.action}
              type="button"
              className={item.action === "update" && newer ? undefined : "secondary"}
              disabled={busy}
              onClick={() => onAction(item.action, stack)}
            >
              <item.icon size={15} />
              {actionVerbs[item.action]}
            </button>
          ))}
        </div>
      </td>
    </tr>
  );
}

function ImpactWarnings({ impact }: { impact: StackImpact | undefined }) {
  if (!impact) return <p className="panel-message"><LoaderCircle className="is-spinning" size={14} /> Checking running work</p>;
  const lines: string[] = [];
  if (impact.runningCopies > 0) lines.push(`${impact.runningCopies} ${impact.runningCopies === 1 ? "copy is" : "copies are"} running. ${impact.runningCopies === 1 ? "It pauses" : "They pause"} and ${impact.runningCopies === 1 ? "resumes" : "resume"} once the stack is back.`);
  const otherJobs = impact.pausedJobs.length - impact.runningCopies;
  if (otherJobs > 0) lines.push(`${otherJobs} other ${otherJobs === 1 ? "job pauses" : "jobs pause"} until the stack is back.`);
  if (impact.activeStreams === null) lines.push("Could not check for active streams.");
  else if (impact.activeStreams > 0) lines.push(`${impact.activeStreams} ${impact.activeStreams === 1 ? "stream is" : "streams are"} playing now.`);
  if (lines.length === 0) return null;
  return (
    <div className="verification-disabled-warning stack-impact" role="alert">
      {lines.map((line) => <p key={line}><TriangleAlert size={14} aria-hidden="true" /> {line}</p>)}
    </div>
  );
}

function pendingTitle(pending: PendingAction): string {
  if (pending.kind === "stack") return `${actionVerbs[pending.action]} ${pending.stack.label}?`;
  if (pending.kind === "ordered") return pending.action === "up-all" ? "Start every stack in order?" : "Stop every stack in order?";
  const changes = [
    pending.autostart === undefined ? null : pending.autostart ? "Turn auto-start on" : "Turn auto-start off",
    pending.holdNextBoot === undefined ? null : pending.holdNextBoot ? "Hold the next boot" : "Clear the boot hold"
  ].filter(Boolean);
  return `${changes.join(" and ")}?`;
}

function interrupts(pending: PendingAction): boolean {
  if (pending.kind === "stack") return pending.action !== "start";
  return pending.kind === "ordered" && pending.action === "down-all";
}

function ConfirmDialog({ pending, onClose, onStarted }: { pending: PendingAction | null; onClose: () => void; onStarted: (operation: StackOperationSummary | null) => void }) {
  const queryClient = useQueryClient();
  const [password, setPassword] = useState("");
  const impact = useQuery({
    queryKey: ["stacks-impact", pending?.kind, pending && "action" in pending ? pending.action : null],
    queryFn: () => request<StackImpact>("/api/stacks/impact"),
    enabled: Boolean(pending && interrupts(pending)),
    staleTime: 0,
    gcTime: 0
  });
  const submit = useMutation({
    mutationFn: async (target: PendingAction) => {
      if (target.kind === "stack") return request<{ operation: StackOperationSummary }>(`/api/stacks/${encodeURIComponent(target.stack.name)}/${target.action}`, { method: "POST", body: JSON.stringify({ password }) });
      if (target.kind === "ordered") return request<{ operation: StackOperationSummary }>(`/api/stacks/${target.action === "up-all" ? "ordered-start" : "ordered-stop"}`, { method: "POST", body: JSON.stringify({ password }) });
      await request("/api/stacks/boot", { method: "PUT", body: JSON.stringify({ password, ...(target.autostart !== undefined ? { autostart: target.autostart } : {}), ...(target.holdNextBoot !== undefined ? { holdNextBoot: target.holdNextBoot } : {}) }) });
      return { operation: null };
    },
    onSuccess: (result) => {
      setPassword("");
      void queryClient.invalidateQueries({ queryKey: stacksKey });
      onStarted(result.operation);
    }
  });
  const close = () => {
    if (submit.isPending) return;
    setPassword("");
    submit.reset();
    onClose();
  };
  const dialogRef = useModalLifecycle(Boolean(pending), close);
  if (!pending) return null;
  const danger = interrupts(pending);
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && close()}>
      <section ref={dialogRef} className="audit-dialog terminate-dialog stack-dialog" role="dialog" aria-modal="true" aria-labelledby="stack-confirm-title" tabIndex={-1}>
        <div className="audit-dialog-header">
          <div className="audit-dialog-title-block">
            <span className="audit-dialog-eyebrow">Stacks</span>
            <h2 id="stack-confirm-title">{pendingTitle(pending)}</h2>
          </div>
          <button type="button" className="icon-button" onClick={close} aria-label="Close" disabled={submit.isPending}><X size={18} /></button>
        </div>
        {danger ? <ImpactWarnings impact={impact.data ?? (impact.isError ? { runningCopies: 0, pausedJobs: [], activeStreams: null } : undefined)} /> : null}
        <form
          className="stack-password"
          onSubmit={(event) => {
            event.preventDefault();
            if (password) submit.mutate(pending);
          }}
        >
          <label>
            <span>Your password</span>
            <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} disabled={submit.isPending} autoFocus />
          </label>
          {submit.error ? <p className="panel-message action-error" role="alert">{submit.error instanceof Error ? submit.error.message : "That did not work."}</p> : null}
          <div className="terminate-dialog-actions">
            <button type="button" className="secondary" onClick={close} disabled={submit.isPending}>Cancel</button>
            <button type="submit" className={danger ? "danger" : undefined} disabled={!password || submit.isPending}>
              {submit.isPending ? <LoaderCircle className="is-spinning" size={16} /> : <Power size={16} />}
              {submit.isPending ? (danger ? "Pausing SRTL's work…" : "Working…") : "Confirm"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

/** Follows one helper operation and shows its log as it grows. */
function OperationLog({ operationId, labels, onDone, onDismiss }: { operationId: string; labels: Map<string, string>; onDone: () => void; onDismiss: () => void }) {
  const { timeFormat } = useUserPreferences();
  const [lines, setLines] = useState<StackOperationPage["lines"]>([]);
  const [page, setPage] = useState<StackOperationPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const next = useRef(0);
  const logRef = useRef<HTMLPreElement>(null);
  const finished = page !== null && page.state !== "running";

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    next.current = 0;
    setLines([]);
    setPage(null);
    setError(null);
    const poll = async () => {
      try {
        const result = await request<StackOperationPage>(`/api/stacks/operations/${operationId}?since=${next.current}`);
        if (stopped) return;
        next.current = result.next;
        setLines((current) => [...current, ...result.lines].slice(-2_000));
        setPage(result);
        setError(null);
        if (result.state !== "running") {
          onDone();
          return;
        }
      } catch (caught) {
        if (stopped) return;
        setError(caught instanceof Error ? caught.message : "Lost track of the action.");
      }
      timer = setTimeout(() => void poll(), 1_000);
    };
    void poll();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
    // onDone is called once per operation; it does not restart the poll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [operationId]);

  useEffect(() => {
    const log = logRef.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [lines.length]);

  const title = page ? `${stackOperationLabels[page.action] ?? "Stack action"}${page.stack ? ` · ${labels.get(page.stack) ?? page.stack}` : ""}` : "Stack action";
  const stateText = !page ? "Starting" : page.state === "running" ? "Running" : page.state === "succeeded" ? "Done" : "Failed";
  return (
    <section className="advanced-settings-section stack-operation" aria-labelledby="stack-operation-title" aria-busy={!finished}>
      <div className="advanced-settings-heading">
        <div>
          <h3 id="stack-operation-title">{title}</h3>
          {page?.startedAt ? <p>{formatDate(page.startedAt, timeFormat)}{page.source && page.source !== "srtl" ? ` · from ${page.source}` : ""}</p> : null}
        </div>
        <span className={`pill ${!finished ? "pill-running" : page?.state === "succeeded" ? "pill-completed" : "pill-failed"}`}>
          {!finished ? <LoaderCircle className="is-spinning" size={13} /> : null}
          {stateText}
        </span>
      </div>
      <pre ref={logRef} className="stack-log" aria-live="polite">
        {lines.length === 0 ? "Waiting for output…" : lines.map((line) => `${formatTime(line.at, timeFormat)}  ${line.text}`).join("\n")}
      </pre>
      {page?.result && finished ? <p className={`panel-message ${page.state === "succeeded" ? "" : "action-error"}`}>{page.result}</p> : null}
      {error ? <p className="panel-message action-error" role="alert">{error}</p> : null}
      {finished || error ? <div className="advanced-settings-actions"><button type="button" className="secondary" onClick={onDismiss}>Close log</button></div> : null}
    </section>
  );
}

function BootSettings({ state, busy, onChange }: { state: StacksState; busy: boolean; onChange: (pending: PendingAction) => void }) {
  const boot = state.status?.boot;
  if (!boot) return null;
  return (
    <section className="advanced-settings-section" aria-labelledby="stack-boot-title">
      <div className="advanced-settings-heading">
        <div><h3 id="stack-boot-title">Boot</h3></div>
        <span className={`pill ${boot.autostart && !boot.holdNextBoot ? "pill-info" : "pill-warning"}`}>{!boot.autostart ? "Only SRTL starts" : boot.holdNextBoot ? "Next boot held" : "Everything starts"}</span>
      </div>
      <div className="advanced-settings-grid">
        <label className="advanced-toggle">
          <input type="checkbox" checked={boot.autostart} disabled={busy} onChange={(event) => onChange({ kind: "boot", autostart: event.target.checked })} />
          <span><strong>Start every stack at boot</strong><small>Off starts only SRTL and its database.</small></span>
        </label>
        <label className="advanced-toggle">
          <input type="checkbox" checked={boot.holdNextBoot} disabled={busy || !boot.autostart} onChange={(event) => onChange({ kind: "boot", holdNextBoot: event.target.checked })} />
          <span><strong>Hold the next boot</strong><small>Once only; clears itself after that boot.</small></span>
        </label>
      </div>
    </section>
  );
}

export function StacksPage() {
  const { can } = useAccess();
  const queryClient = useQueryClient();
  const { timeFormat } = useUserPreferences();
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [followed, setFollowed] = useState<string | null>(null);
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  const enabled = me.data?.features?.stacks === true;
  const stacks = useQuery({
    queryKey: stacksKey,
    queryFn: () => request<StacksState>("/api/stacks"),
    enabled: can("stacks.manage") && enabled,
    retry: false,
    refetchInterval: (query) => (query.state.data?.status?.operation || followed ? 2_000 : 10_000)
  });
  const checkUpdates = useMutation({
    mutationFn: () => request<{ checkedAt: string; checked: number }>("/api/stacks/updates/check", { method: "POST" }),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: stacksKey })
  });

  // An action someone started elsewhere (the command line, or another browser) is followed too.
  const runningId = stacks.data?.status?.operation?.id ?? null;
  useEffect(() => {
    if (runningId && runningId !== followed) setFollowed(runningId);
  }, [runningId, followed]);

  if (!can("stacks.manage")) return <NotAllowed />;

  const state = stacks.data;
  const status = state?.status ?? null;
  const busy = Boolean(status?.operation) || checkUpdates.isPending;
  const hold = state?.hold;
  const stackNames = new Set(status?.stacks.map((stack) => stack.name) ?? []);
  const looseMounts = (state?.mounts ?? []).filter((mount) => !mount.stack || !stackNames.has(mount.stack));

  return (
    <div className="page-stack">
      <Panel
        title="Stacks"
        className="stacks-panel"
        icon={<Boxes size={18} />}
        actions={status ? (
          <>
            <button type="button" className="secondary" disabled={busy} onClick={() => checkUpdates.mutate()}>
              <RefreshCw className={checkUpdates.isPending ? "is-spinning" : undefined} size={15} />
              {checkUpdates.isPending ? "Checking…" : "Check for updates"}
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={() => setPending({ kind: "ordered", action: "up-all" })}>
              <Play size={15} />Start all
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={() => setPending({ kind: "ordered", action: "down-all" })}>
              <Square size={15} />Stop all
            </button>
          </>
        ) : null}
      >
        <div className="advanced-settings">
          {stacks.isLoading ? <p className="panel-message" role="status"><LoaderCircle className="is-spinning" size={15} /> Asking the stack helper</p> : null}
          {me.data && !enabled ? <p className="panel-message" role="status">Stack management is off on this server.</p> : null}
          {stacks.error ? <p className="panel-message action-error" role="alert">{stacks.error.message}</p> : null}
          {state && !state.configured ? (
            <p className="verification-disabled-warning backup-alert" role="status"><CircleAlert size={15} aria-hidden="true" /> <span>The stack helper is not set up on this server.{state.message ? ` ${state.message}` : ""}</span></p>
          ) : null}
          {state?.problem === "unreachable" || state?.problem === "rejected" ? (
            <p className="verification-disabled-warning backup-alert" role="alert"><TriangleAlert size={15} aria-hidden="true" /> <span>{state.message ?? "The stack helper is not answering."}</span></p>
          ) : null}
          {hold?.held ? (
            <p className="verification-disabled-warning backup-alert" role="status"><TriangleAlert size={15} aria-hidden="true" /> <span>Scans, copies and purges are paused: {hold.reason}.</span></p>
          ) : null}
          {looseMounts.length > 0 ? (
            <section className="advanced-settings-section" aria-labelledby="stack-mounts-title">
              <div className="advanced-settings-heading"><div><h3 id="stack-mounts-title">Required mounts</h3></div></div>
              <MountList mounts={looseMounts} label="Required mounts" />
            </section>
          ) : null}
          {checkUpdates.error ? <p className="panel-message action-error" role="alert">{checkUpdates.error.message}</p> : null}
          {status && !status.docker ? <p className="panel-message action-error" role="alert">Docker is not answering on the host.</p> : null}

          {followed ? (
            <OperationLog
              key={followed}
              operationId={followed}
              labels={new Map(status?.stacks.map((stack) => [stack.name, stack.label]) ?? [])}
              onDone={() => void queryClient.invalidateQueries({ queryKey: stacksKey })}
              onDismiss={() => setFollowed(null)}
            />
          ) : null}

          {status ? (
            <section className="advanced-settings-section" aria-labelledby="stack-list-title">
              <div className="advanced-settings-heading">
                <div>
                  <h3 id="stack-list-title">Status</h3>
                  <p>Checked {formatDate(status.checkedAt, timeFormat)}{status.updatesCheckedAt ? ` · images checked ${formatDate(status.updatesCheckedAt, timeFormat)}` : ""}</p>
                </div>
              </div>
              <div className="backup-table-scroll stack-table-scroll">
                <table aria-label="Stacks">
                  <thead>
                    <tr>
                      <th scope="col">Stack</th>
                      <th scope="col">State</th>
                      <th scope="col">Containers</th>
                      <th scope="col"><span className="sr-only">Actions</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {status.stacks.map((stack) => (
                      <StackRow key={stack.name} stack={stack} mounts={(state?.mounts ?? []).filter((mount) => mount.stack === stack.name)} busy={busy} onAction={(action, target) => setPending({ kind: "stack", action, stack: target })} />
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}

          {state ? <BootSettings state={state} busy={busy} onChange={setPending} /> : null}
        </div>
      </Panel>
      <ConfirmDialog
        pending={pending}
        onClose={() => setPending(null)}
        onStarted={(operation) => {
          setPending(null);
          if (operation?.id) setFollowed(operation.id);
        }}
      />
    </div>
  );
}
