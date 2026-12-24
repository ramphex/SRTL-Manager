import { useEffect, useId, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ArrowUpCircle, Boxes, CheckCircle2, CircleAlert, LoaderCircle, Plus, RotateCcw, Trash2, TriangleAlert, X } from "lucide-react";
import { stackListLimits, stackNamePattern, stackUnprintablePattern, stackUrlProblem, type StackCandidate, type StackDefinition, type StackDefinitionInput, type StackHelperCompatibility, type StackHelperUpdateResult, type StackList, type StackListSettings } from "../shared/stacks";
import { api, request } from "./api";
import { Panel } from "./App";
import { useModalLifecycle } from "./appShared";
import { CopyButton } from "./copyButton";

const stackListKey = ["stack-list"] as const;

type Draft = StackDefinition & { key: string };

/** The helper is older than this SRTL needs: its version, the Update button when it can update itself, and the command. */
export function HelperUpdateNotice({ helper }: { helper: StackHelperCompatibility }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [updatedTo, setUpdatedTo] = useState<string | null>(null);
  return (
    <>
      <div className="stack-helper-update" role="status">
        <p className="verification-disabled-warning backup-alert">
          <CircleAlert size={15} aria-hidden="true" />
          <span>
            {updatedTo
              ? `The stack helper was updated to ${updatedTo} and is restarting.`
              : `The stack helper needs updating: version ${helper.version} is installed, ${helper.requiredVersion} or newer is needed.`}
          </span>
        </p>
        {updatedTo ? null : (
          <div className="stack-helper-command">
            {helper.canUpdate ? (
              <button type="button" onClick={() => setOpen(true)}>
                <ArrowUpCircle size={16} />Update helper
              </button>
            ) : null}
            <code aria-label="Update command">{helper.updateCommand}</code>
            <CopyButton text={helper.updateCommand} label="Copy command" />
          </div>
        )}
      </div>
      <HelperUpdateDialog
        open={open}
        onClose={() => setOpen(false)}
        onUpdated={(result) => {
          setOpen(false);
          setUpdatedTo(result.to);
          // The helper restarts through systemd a moment after it answers.
          window.setTimeout(() => {
            void queryClient.invalidateQueries({ queryKey: ["stacks"] });
            void queryClient.invalidateQueries({ queryKey: stackListKey });
          }, 4_000);
        }}
      />
    </>
  );
}

/** SRTL's worker still holds the secret that allows every action, from before helper 2.1. */
export function WorkerSecretNotice({ command }: { command: string }) {
  return (
    <div className="stack-helper-update" role="status">
      <p className="verification-disabled-warning backup-alert">
        <CircleAlert size={15} aria-hidden="true" />
        <span>SRTL's worker still has the stack helper's full secret. Run this on the server:</span>
      </p>
      <div className="stack-helper-command">
        <code aria-label="Setup command">{command}</code>
        <CopyButton text={command} label="Copy command" />
      </div>
    </div>
  );
}

function HelperUpdateDialog({ open, onClose, onUpdated }: { open: boolean; onClose: () => void; onUpdated: (result: StackHelperUpdateResult) => void }) {
  const [password, setPassword] = useState("");
  const update = useMutation({
    mutationFn: () => request<{ result: StackHelperUpdateResult }>("/api/stacks/helper-update", { method: "POST", body: JSON.stringify({ password }) }),
    onSuccess: (body) => {
      setPassword("");
      onUpdated(body.result);
    }
  });
  const close = () => {
    if (update.isPending) return;
    setPassword("");
    update.reset();
    onClose();
  };
  const dialogRef = useModalLifecycle(open, close);
  if (!open) return null;
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && close()}>
      <section ref={dialogRef} className="audit-dialog terminate-dialog stack-dialog" role="dialog" aria-modal="true" aria-labelledby="stack-helper-update-title" tabIndex={-1}>
        <div className="audit-dialog-header">
          <div className="audit-dialog-title-block">
            <span className="audit-dialog-eyebrow">Stacks</span>
            <h2 id="stack-helper-update-title">Update the stack helper?</h2>
          </div>
          <button type="button" className="icon-button" onClick={close} aria-label="Close" disabled={update.isPending}><X size={18} /></button>
        </div>
        <form
          className="stack-password"
          onSubmit={(event) => {
            event.preventDefault();
            if (password) update.mutate();
          }}
        >
          <label>
            <span>Your password</span>
            <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} disabled={update.isPending} autoFocus />
          </label>
          {update.error ? <p className="panel-message action-error" role="alert">{update.error instanceof Error ? update.error.message : "That did not work."}</p> : null}
          <div className="terminate-dialog-actions">
            <button type="button" className="secondary" onClick={close} disabled={update.isPending}>Cancel</button>
            <button type="submit" disabled={!password || update.isPending}>
              {update.isPending ? <LoaderCircle className="is-spinning" size={16} /> : <ArrowUpCircle size={16} />}
              {update.isPending ? "Updating…" : "Update"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

function toDrafts(list: StackList): Draft[] {
  return list.stacks.map((stack, index) => ({ ...stack, mounts: stack.mounts.map((mount) => ({ ...mount })), key: `saved-${index}-${stack.name}` }));
}

function toInput(draft: Draft): StackDefinitionInput {
  const url = draft.url?.trim() ? draft.url.trim() : null;
  return {
    name: draft.name.trim(),
    label: draft.label.trim(),
    source: draft.source,
    self: draft.self,
    gate: draft.self ? false : draft.gate,
    srtlDepends: draft.srtlDepends,
    downAll: draft.self ? false : draft.downAll,
    health: draft.health,
    url,
    mounts: draft.mounts.map((mount) => ({ path: mount.path.trim(), fstype: mount.fstype?.trim() ? mount.fstype.trim() : null, mountpoint: mount.mountpoint, notEmpty: mount.notEmpty }))
  };
}

function sameList(drafts: Draft[], list: StackList | null | undefined): boolean {
  if (!list) return drafts.length === 0;
  return JSON.stringify(drafts.map(toInput)) === JSON.stringify(list.stacks.map((stack) => toInput({ ...stack, key: "" })));
}

/** The first thing that keeps the list from being saved, in a few words, or null. */
function listProblem(drafts: Draft[]): string | null {
  if (drafts.length === 0) return "Keep at least one stack.";
  const names = new Set<string>();
  for (const draft of drafts) {
    const name = draft.name.trim();
    if (!stackNamePattern.test(name)) return `Name "${name || "(empty)"}": lowercase letters, digits and dashes, up to 40.`;
    if (names.has(name)) return `Name "${name}" is used twice.`;
    names.add(name);
    if (!draft.label.trim()) return `${name}: label is empty.`;
    if (stackUnprintablePattern.test(draft.label)) return `${name}: the label has characters that cannot be printed.`;
    const urlProblem = draft.url?.trim() ? stackUrlProblem(draft.url.trim()) : null;
    if (urlProblem) return `${name}: ${urlProblem}.`;
    if (draft.mounts.some((mount) => !mount.path.trim().startsWith("/"))) return `${name}: a mount check folder must start with /.`;
    if (draft.mounts.some((mount) => stackUnprintablePattern.test(mount.path) || stackUnprintablePattern.test(mount.fstype ?? ""))) return `${name}: a mount check has characters that cannot be printed.`;
  }
  const own = drafts.filter((draft) => draft.self).length;
  if (own !== 1) return "Mark exactly one stack as Runs SRTL.";
  return null;
}

function candidateText(candidate: StackCandidate): string {
  if (blocked(candidate)) return `${candidate.project ?? candidate.target} · ${candidate.problem}`;
  if (candidate.kind === "compose") return `${candidate.project ?? "Compose"} · ${candidate.target}${candidate.total ? ` · ${candidate.running ?? 0}/${candidate.total} running` : ""}`;
  return `${candidate.target}${candidate.state ? ` · ${candidate.state}` : ""}`;
}

/** The helper will not take it into the list. A stack that is already in it can stay. */
function blocked(candidate: StackCandidate): boolean {
  return Boolean(candidate.problem) && !candidate.usedBy;
}

function suggestedName(candidate: StackCandidate, taken: Set<string>): string {
  const base = (candidate.project ?? candidate.target.replace(/\.(service|mount|automount)$/, ""))
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36) || "stack";
  let name = base;
  for (let index = 2; taken.has(name); index += 1) name = `${base.slice(0, 36)}-${index}`;
  return name;
}

function newDraft(candidate: StackCandidate, taken: Set<string>): Draft {
  return {
    key: `new-${candidate.id}-${Date.now()}`,
    name: suggestedName(candidate, taken),
    label: (candidate.project ?? candidate.target).slice(0, stackListLimits.labelChars),
    source: candidate.id,
    kind: candidate.kind,
    target: candidate.target,
    project: candidate.project,
    self: false,
    gate: false,
    srtlDepends: false,
    downAll: true,
    health: "healthy",
    url: null,
    mounts: []
  };
}

function SourceOptions({ candidates }: { candidates: StackCandidate[] }) {
  const compose = candidates.filter((candidate) => candidate.kind === "compose");
  const units = candidates.filter((candidate) => candidate.kind === "systemd");
  return (
    <>
      {compose.length ? <optgroup label="Compose projects">{compose.map((candidate) => <option key={candidate.id} value={candidate.id} disabled={blocked(candidate)}>{candidateText(candidate)}</option>)}</optgroup> : null}
      {units.length ? <optgroup label="System units">{units.map((candidate) => <option key={candidate.id} value={candidate.id} disabled={blocked(candidate)}>{candidateText(candidate)}</option>)}</optgroup> : null}
    </>
  );
}

function StackEditor({ draft, index, count, choices, disabled, onChange, onMove, onRemove }: {
  draft: Draft;
  index: number;
  count: number;
  /** Projects and units this stack may switch to: its own, and every one no other stack uses. */
  choices: StackCandidate[];
  disabled: boolean;
  onChange: (change: Partial<Draft>) => void;
  onMove: (offset: -1 | 1) => void;
  onRemove: () => void;
}) {
  const id = useId();
  const title = draft.label.trim() || draft.name || "Stack";
  const updateMount = (mountIndex: number, change: Partial<Draft["mounts"][number]>) => onChange({ mounts: draft.mounts.map((mount, position) => (position === mountIndex ? { ...mount, ...change } : mount)) });
  return (
    <li className="advanced-settings-section stack-editor-item" aria-label={title}>
      <div className="stack-editor-head">
        <span className="stack-editor-order">{index + 1}</span>
        <div className="stack-editor-title">
          <strong>{title}</strong>
          <small>{draft.kind === "compose" ? "Compose" : "System unit"} · <span className="stack-mount-path">{draft.target}</span></small>
          {draft.problem ? <small className="stack-problem">{draft.problem}</small> : null}
        </div>
        <div className="stack-editor-buttons">
          <button type="button" className="secondary icon-only" aria-label={`Move ${title} up`} disabled={disabled || index === 0} onClick={() => onMove(-1)}><ArrowUp size={15} /></button>
          <button type="button" className="secondary icon-only" aria-label={`Move ${title} down`} disabled={disabled || index === count - 1} onClick={() => onMove(1)}><ArrowDown size={15} /></button>
          <button type="button" className="secondary icon-only" aria-label={`Remove ${title}`} disabled={disabled} onClick={onRemove}><Trash2 size={15} /></button>
        </div>
      </div>
      <div className="stack-editor-fields">
        <label className="stack-editor-field">
          <span>Name</span>
          <input id={`${id}-name`} value={draft.name} maxLength={40} disabled={disabled} autoComplete="off" spellCheck={false} onChange={(event) => onChange({ name: event.target.value })} />
        </label>
        <label className="stack-editor-field">
          <span>Label</span>
          <input value={draft.label} maxLength={stackListLimits.labelChars} disabled={disabled} autoComplete="off" onChange={(event) => onChange({ label: event.target.value })} />
        </label>
        <label className="stack-editor-field stack-editor-wide">
          <span>Project or unit</span>
          <select
            value={draft.source}
            disabled={disabled}
            onChange={(event) => {
              const picked = choices.find((candidate) => candidate.id === event.target.value);
              if (!picked) return;
              const toUnit = picked.kind === "systemd";
              onChange({ source: picked.id, kind: picked.kind, target: picked.target, project: picked.project, ...(toUnit ? { self: false, health: "healthy" as const } : {}) });
            }}
          >
            <SourceOptions candidates={choices} />
          </select>
        </label>
        {draft.kind === "compose" ? (
          <label className="stack-editor-field">
            <span>Up when</span>
            <select value={draft.health} disabled={disabled} onChange={(event) => onChange({ health: event.target.value === "running" ? "running" : "healthy" })}>
              <option value="healthy">Healthy</option>
              <option value="running">Running</option>
            </select>
          </label>
        ) : null}
        <label className="stack-editor-field stack-editor-wide">
          <span>URL check</span>
          <input type="url" value={draft.url ?? ""} maxLength={stackListLimits.urlChars} disabled={disabled} placeholder="http://127.0.0.1:8080/health" autoComplete="off" spellCheck={false} onChange={(event) => onChange({ url: event.target.value })} />
        </label>
      </div>
      <div className="stack-editor-flags">
        <label><input type="checkbox" checked={draft.self} disabled={disabled || draft.kind !== "compose"} onChange={(event) => onChange({ self: event.target.checked, ...(event.target.checked ? { gate: false, downAll: false } : { downAll: true }) })} />Runs SRTL</label>
        <label><input type="checkbox" checked={draft.gate && !draft.self} disabled={disabled || draft.self} onChange={(event) => onChange({ gate: event.target.checked })} />Gate</label>
        <label><input type="checkbox" checked={draft.srtlDepends} disabled={disabled} onChange={(event) => onChange({ srtlDepends: event.target.checked })} />SRTL depends on it</label>
        <label><input type="checkbox" checked={draft.downAll && !draft.self} disabled={disabled || draft.self} onChange={(event) => onChange({ downAll: event.target.checked })} />Stopped by Stop all</label>
      </div>
      <div className="stack-editor-mounts">
        <span className="stack-editor-subtitle">Mount checks</span>
        {draft.mounts.length ? (
          <ul>
            {draft.mounts.map((mount, mountIndex) => (
              <li key={mountIndex} className="stack-editor-mount">
                <label className="stack-editor-field stack-editor-wide">
                  <span>Folder</span>
                  <input value={mount.path} maxLength={stackListLimits.pathChars} disabled={disabled} placeholder="/mnt/library" autoComplete="off" spellCheck={false} onChange={(event) => updateMount(mountIndex, { path: event.target.value })} />
                </label>
                <label className="stack-editor-field">
                  <span>Filesystem type</span>
                  <input value={mount.fstype ?? ""} maxLength={stackListLimits.fstypeChars} disabled={disabled} placeholder="^nfs4?$" autoComplete="off" spellCheck={false} onChange={(event) => updateMount(mountIndex, { fstype: event.target.value })} />
                </label>
                <label className="stack-editor-check"><input type="checkbox" checked={mount.mountpoint} disabled={disabled} onChange={(event) => updateMount(mountIndex, { mountpoint: event.target.checked })} />Mount point</label>
                <label className="stack-editor-check"><input type="checkbox" checked={mount.notEmpty} disabled={disabled} onChange={(event) => updateMount(mountIndex, { notEmpty: event.target.checked })} />Not empty</label>
                <button type="button" className="secondary icon-only" aria-label={`Remove mount check ${mountIndex + 1} of ${title}`} disabled={disabled} onClick={() => onChange({ mounts: draft.mounts.filter((_, position) => position !== mountIndex) })}><X size={15} /></button>
              </li>
            ))}
          </ul>
        ) : null}
        <div>
          <button type="button" className="secondary" disabled={disabled || draft.mounts.length >= stackListLimits.mountChecks} onClick={() => onChange({ mounts: [...draft.mounts, { path: "", fstype: null, mountpoint: false, notEmpty: true }] })}>
            <Plus size={15} />Add mount check
          </button>
        </div>
      </div>
    </li>
  );
}

function SaveDialog({ open, drafts, revision, onClose, onSaved }: { open: boolean; drafts: Draft[]; revision: string; onClose: () => void; onSaved: (list: StackList) => void }) {
  const [password, setPassword] = useState("");
  const save = useMutation({
    mutationFn: () => request<{ list: StackList }>("/api/stacks/list", { method: "PUT", body: JSON.stringify({ password, revision, stacks: drafts.map(toInput) }) }),
    onSuccess: (result) => {
      setPassword("");
      onSaved(result.list);
    }
  });
  const close = () => {
    if (save.isPending) return;
    setPassword("");
    save.reset();
    onClose();
  };
  const dialogRef = useModalLifecycle(open, close);
  if (!open) return null;
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && close()}>
      <section ref={dialogRef} className="audit-dialog terminate-dialog stack-dialog" role="dialog" aria-modal="true" aria-labelledby="stack-list-save-title" tabIndex={-1}>
        <div className="audit-dialog-header">
          <div className="audit-dialog-title-block">
            <span className="audit-dialog-eyebrow">Stacks</span>
            <h2 id="stack-list-save-title">Save the stack list?</h2>
          </div>
          <button type="button" className="icon-button" onClick={close} aria-label="Close" disabled={save.isPending}><X size={18} /></button>
        </div>
        <form
          className="stack-password"
          onSubmit={(event) => {
            event.preventDefault();
            if (password) save.mutate();
          }}
        >
          <label>
            <span>Your password</span>
            <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} disabled={save.isPending} autoFocus />
          </label>
          {save.error ? <p className="panel-message action-error" role="alert">{save.error instanceof Error ? save.error.message : "That did not work."}</p> : null}
          <div className="terminate-dialog-actions">
            <button type="button" className="secondary" onClick={close} disabled={save.isPending}>Cancel</button>
            <button type="submit" disabled={!password || save.isPending}>
              {save.isPending ? <LoaderCircle className="is-spinning" size={16} /> : <CheckCircle2 size={16} />}
              {save.isPending ? "Saving…" : "Save"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}

export function StackSettingsPanel() {
  const queryClient = useQueryClient();
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  const enabled = me.data?.features?.stacks === true;
  const settings = useQuery({
    queryKey: stackListKey,
    queryFn: () => request<StackListSettings>("/api/stacks/list"),
    enabled,
    retry: false,
    refetchOnWindowFocus: false
  });
  const list = settings.data?.list ?? null;
  /** The saved list the drafts started from. */
  const [base, setBase] = useState<StackList | null>(null);
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [adding, setAdding] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const dirty = drafts !== null && !sameList(drafts, base);

  // A fresh read replaces the drafts only while nothing is being edited.
  useEffect(() => {
    if (!list || dirty) return;
    setBase(list);
    setDrafts(toDrafts(list));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list]);

  const candidates = useMemo(() => settings.data?.candidates?.candidates ?? [], [settings.data]);
  const editing = drafts ?? [];
  const used = new Set(editing.map((draft) => draft.source));
  const unused = candidates.filter((candidate) => !used.has(candidate.id));
  const stale = dirty && list !== null && base !== null && base.revision !== list.revision;
  const problem = drafts ? listProblem(drafts) : null;
  const choicesFor = (draft: Draft): StackCandidate[] => [
    candidates.find((candidate) => candidate.id === draft.source) ?? { id: draft.source, kind: draft.kind, project: draft.project, target: draft.target, running: null, total: null, state: null, usedBy: draft.name },
    ...unused
  ];

  const change = (index: number, update: Partial<Draft>) => {
    setSaved(false);
    setDrafts((current) => (current ?? []).map((draft, position) => {
      // What the helper said about the saved stack no longer holds once that part is edited.
      if (position === index) return { ...draft, ...("url" in update || "mounts" in update || "source" in update ? { problem: null } : {}), ...update };
      // Only one stack runs SRTL.
      return update.self ? { ...draft, self: false, downAll: draft.self ? true : draft.downAll } : draft;
    }));
  };
  const move = (index: number, offset: -1 | 1) => {
    setSaved(false);
    setDrafts((current) => {
      const next = [...(current ?? [])];
      const [item] = next.splice(index, 1);
      next.splice(index + offset, 0, item!);
      return next;
    });
  };
  const remove = (index: number) => {
    setSaved(false);
    setDrafts((current) => (current ?? []).filter((_, position) => position !== index));
  };
  const add = () => {
    const candidate = unused.find((item) => item.id === adding);
    if (!candidate) return;
    setSaved(false);
    setDrafts((current) => [...(current ?? []), newDraft(candidate, new Set((current ?? []).map((draft) => draft.name)))]);
    setAdding("");
  };
  const discard = () => {
    if (!list) return;
    setSaved(false);
    setBase(list);
    setDrafts(toDrafts(list));
  };

  const data = settings.data;
  const helper = data?.helper ?? null;
  const ready = Boolean(base && drafts && helper?.upToDate);
  const limit = list?.limits.stacks ?? stackListLimits.stacks;

  return (
    <Panel title="Stacks" icon={<Boxes size={18} />}>
      <div className="advanced-settings stack-settings">
        {me.data && !enabled ? <p className="panel-message" role="status">Stack management is off on this server.</p> : null}
        {settings.isLoading ? <p className="panel-message" role="status"><LoaderCircle className="is-spinning" size={15} /> Asking the stack helper</p> : null}
        {settings.error ? <p className="panel-message action-error" role="alert">{settings.error.message}</p> : null}
        {data && !data.configured ? (
          <p className="verification-disabled-warning backup-alert" role="status"><CircleAlert size={15} aria-hidden="true" /> <span>The stack helper is not set up on this server.{data.message ? ` ${data.message}` : ""}</span></p>
        ) : null}
        {data?.problem === "unreachable" || data?.problem === "rejected" ? (
          <p className="verification-disabled-warning backup-alert" role="alert"><TriangleAlert size={15} aria-hidden="true" /> <span>{data.message ?? "The stack helper is not answering."}</span></p>
        ) : null}
        {helper && !helper.upToDate ? <HelperUpdateNotice helper={helper} /> : null}
        {helper?.secretCommand ? <WorkerSecretNotice command={helper.secretCommand} /> : null}
        {list?.problem ? <p className="verification-disabled-warning backup-alert" role="alert"><TriangleAlert size={15} aria-hidden="true" /> <span>{list.problem}</span></p> : null}
        {data?.candidatesError ? <p className="panel-message action-error" role="alert">{data.candidatesError}</p> : null}
        {data?.candidates && !data.candidates.docker ? <p className="panel-message action-error" role="alert">Docker is not answering on the host.</p> : null}

        {ready ? (
          <>
            {editing.length ? (
              <ol className="stack-editor-list" aria-label="Stack list">
                {editing.map((draft, index) => (
                  <StackEditor
                    key={draft.key}
                    draft={draft}
                    index={index}
                    count={editing.length}
                    choices={choicesFor(draft)}
                    disabled={saving}
                    onChange={(update) => change(index, update)}
                    onMove={(offset) => move(index, offset)}
                    onRemove={() => remove(index)}
                  />
                ))}
              </ol>
            ) : <p className="panel-message" role="status">No stacks.</p>}

            <div className="stack-editor-add">
              <label className="stack-editor-field stack-editor-wide">
                <span>Add a project or unit</span>
                <select value={adding} onChange={(event) => setAdding(event.target.value)} disabled={saving || unused.length === 0 || editing.length >= limit}>
                  <option value="">{unused.length ? "Choose…" : "Nothing else found"}</option>
                  <SourceOptions candidates={unused} />
                </select>
              </label>
              <button type="button" className="secondary" disabled={!adding || saving || editing.length >= limit} onClick={add}><Plus size={15} />Add stack</button>
            </div>

            <div className="advanced-settings-actions">
              {stale ? <span className="error" role="alert">The list changed on the host. Discard to load it.</span> : problem && dirty ? <span className="error" role="alert">{problem}</span> : saved ? <span className="success" role="status">Saved</span> : null}
              <button type="button" className="secondary" disabled={!dirty || saving} onClick={discard}><RotateCcw size={15} />Discard changes</button>
              <button type="button" disabled={!dirty || Boolean(problem) || stale || saving} onClick={() => setSaving(true)}><CheckCircle2 size={15} />Save stacks</button>
            </div>
          </>
        ) : null}
      </div>
      <SaveDialog
        open={saving}
        drafts={editing}
        revision={base?.revision ?? ""}
        onClose={() => setSaving(false)}
        onSaved={(next) => {
          setSaving(false);
          setSaved(true);
          setBase(next);
          setDrafts(toDrafts(next));
          queryClient.setQueryData<StackListSettings>(stackListKey, (current) => (current ? { ...current, list: next } : current));
          void queryClient.invalidateQueries({ queryKey: stackListKey });
          void queryClient.invalidateQueries({ queryKey: ["stacks"] });
        }}
      />
    </Panel>
  );
}
