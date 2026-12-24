import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Ban, LoaderCircle, Plus, Save, Ticket, UserMinus, Users, X } from "lucide-react";
import {
  inviteLimits,
  inviteRemovalText,
  type InvitationsState,
  type InviteCreateInput,
  type InviteLibrary,
  type InviteRecord,
  type InviteServer,
  type InviteStatus,
  type JoinedUser
} from "../shared/invitations";
import { api, request } from "./api";
import { Panel } from "./App";
import { formatDate, useModalLifecycle, useUserPreferences } from "./appShared";
import { useAccess } from "./access";
import { CopyButton } from "./copyButton";
import { MediaServersRequired } from "./mediaServersRequired";
import { NotAllowed } from "./notAllowed";
import { MediaServerIcon } from "./serverIcons";

const invitesKey = ["invites"] as const;

const statusLabels: Record<InviteStatus, string> = { active: "Active", expired: "Expired", used_up: "Used up", revoked: "Revoked" };
const statusTones: Record<InviteStatus, string> = { active: "pill-completed", expired: "pill-info", used_up: "pill-info", revoked: "pill-failed" };

export function joinLink(invite: Pick<InviteRecord, "code">, joinOrigin: string | null): string {
  return `${joinOrigin ?? window.location.origin}/join/${invite.code}`;
}

const validDayChoices: Array<{ value: number | null; label: string }> = [
  { value: 1, label: "1 day" },
  { value: 7, label: "7 days" },
  { value: 30, label: "30 days" },
  { value: null, label: "Never" }
];

function numberOrNull(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function ServerLibraries({ server, selected, onChange }: { server: InviteServer; selected: string[] | null; onChange: (next: string[] | null) => void }) {
  const libraries = useQuery({
    queryKey: ["invite-libraries", server.id],
    queryFn: () => request<{ libraries: InviteLibrary[] }>(`/api/invites/servers/${encodeURIComponent(server.id)}/libraries`),
    enabled: selected !== null,
    staleTime: 60_000
  });
  const on = selected !== null;
  return (
    <fieldset className="invite-server">
      <legend>
        <label className="invite-check">
          <input type="checkbox" checked={on} disabled={!server.ready} onChange={(event) => onChange(event.target.checked ? [] : null)} />
          <MediaServerIcon kind={server.kind} decorative />
          <span>{server.name}</span>
        </label>
      </legend>
      {!server.ready ? <p className="invite-muted">{server.kind === "plex" ? "Sign in with Plex in Settings > Media servers first." : "Add an API key in Settings > Media servers first."}</p> : null}
      {on ? (
        libraries.isLoading ? <p className="panel-message" role="status"><LoaderCircle className="is-spinning" size={15} /> Loading libraries</p>
          : libraries.error ? <p className="panel-message action-error" role="alert">{libraries.error.message}</p>
            : (
              <div className="invite-libraries" role="group" aria-label={`${server.name} libraries`}>
                {(libraries.data?.libraries ?? []).map((library) => (
                  <label key={library.id} className="invite-check">
                    <input
                      type="checkbox"
                      checked={selected.includes(library.id)}
                      onChange={(event) => onChange(event.target.checked ? [...selected, library.id] : selected.filter((id) => id !== library.id))}
                    />
                    <span>{library.name}</span>
                  </label>
                ))}
              </div>
            )
      ) : null}
    </fieldset>
  );
}

function CreateInviteDialog({ open, servers, joinOrigin, onClose }: { open: boolean; servers: InviteServer[]; joinOrigin: string | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [label, setLabel] = useState("");
  const [validDays, setValidDays] = useState<number | null>(7);
  const [maxUses, setMaxUses] = useState("1");
  const [accountDays, setAccountDays] = useState("");
  const [selection, setSelection] = useState<Record<string, string[] | null>>({});
  const [created, setCreated] = useState<InviteRecord | null>(null);
  const reset = () => { setLabel(""); setValidDays(7); setMaxUses("1"); setAccountDays(""); setSelection({}); setCreated(null); };
  const create = useMutation({
    mutationFn: (input: InviteCreateInput) => request<{ invite: InviteRecord; state: InvitationsState }>("/api/invites", { method: "POST", body: JSON.stringify(input) }),
    onSuccess: (result) => {
      queryClient.setQueryData(invitesKey, result.state);
      setCreated(result.invite);
    }
  });
  const close = () => {
    if (create.isPending) return;
    reset();
    create.reset();
    onClose();
  };
  const dialogRef = useModalLifecycle(open, close);
  if (!open) return null;

  const grants = Object.entries(selection).filter((entry): entry is [string, string[]] => entry[1] !== null).map(([serverId, libraryIds]) => ({ serverId, libraryIds }));
  const uses = numberOrNull(maxUses);
  const days = numberOrNull(accountDays);
  const valid = grants.length > 0 && grants.every((grant) => grant.libraryIds.length > 0) && !Number.isNaN(uses) && !Number.isNaN(days);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    create.mutate({ label: label.trim() || undefined, validDays, maxUses: uses, accountDays: days, grants });
  };
  // One server of each kind; picking a second Plex or Jellyfin server swaps it in.
  const choose = (server: InviteServer, next: string[] | null) => {
    setSelection((current) => {
      const updated: Record<string, string[] | null> = { ...current, [server.id]: next };
      if (next !== null) for (const other of servers) if (other.id !== server.id && other.kind === server.kind) updated[other.id] = null;
      return updated;
    });
  };

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && close()}>
      <section ref={dialogRef} className="audit-dialog invite-dialog" role="dialog" aria-modal="true" aria-labelledby="invite-create-title" tabIndex={-1}>
        <div className="audit-dialog-header">
          <div className="audit-dialog-title-block">
            <span className="audit-dialog-eyebrow">Invites</span>
            <h2 id="invite-create-title">{created ? "Invite ready" : "New invite"}</h2>
          </div>
          <button type="button" className="icon-button" onClick={close} aria-label="Close" disabled={create.isPending}><X size={18} /></button>
        </div>
        {created ? (
          <div className="invite-created">
            <input id="invite-created-link" className="invite-link-field" readOnly value={joinLink(created, joinOrigin)} onFocus={(event) => event.currentTarget.select()} aria-label="Invite link" />
            <div className="terminate-dialog-actions">
              <CopyButton text={joinLink(created, joinOrigin)} label="Copy link" fallbackInputId="invite-created-link" />
              <button type="button" onClick={close}>Done</button>
            </div>
          </div>
        ) : (
          <form className="invite-form" onSubmit={submit}>
            <label className="invite-field">
              <span>Label</span>
              <input value={label} maxLength={inviteLimits.maxLabelLength} onChange={(event) => setLabel(event.target.value)} placeholder="Optional" />
            </label>
            {servers.map((server) => <ServerLibraries key={server.id} server={server} selected={selection[server.id] ?? null} onChange={(next) => choose(server, next)} />)}
            <div className="invite-field-row">
              <label className="invite-field">
                <span>Link expires after</span>
                <select value={validDays === null ? "never" : String(validDays)} onChange={(event) => setValidDays(event.target.value === "never" ? null : Number(event.target.value))}>
                  {validDayChoices.map((choice) => <option key={choice.label} value={choice.value === null ? "never" : String(choice.value)}>{choice.label}</option>)}
                </select>
              </label>
              <label className="invite-field">
                <span>Uses</span>
                <input inputMode="numeric" value={maxUses} onChange={(event) => setMaxUses(event.target.value)} placeholder="No limit" />
              </label>
              <label className="invite-field">
                <span>Access lasts (days)</span>
                <input inputMode="numeric" value={accountDays} onChange={(event) => setAccountDays(event.target.value)} placeholder="No limit" />
              </label>
            </div>
            {create.error ? <p className="panel-message action-error" role="alert">{create.error.message}</p> : null}
            <div className="terminate-dialog-actions">
              <button type="button" className="secondary" onClick={close} disabled={create.isPending}>Cancel</button>
              <button type="submit" disabled={!valid || create.isPending}>
                {create.isPending ? <LoaderCircle className="is-spinning" size={16} /> : <Plus size={16} />}
                Create invite
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}

/** Removing someone who joined with a link for Jellyfin alone stops the link: a new username would let them back in. */
function linkStoppedByRemoval(user: JoinedUser, invites: InviteRecord[]): InviteRecord | null {
  if (user.joinFailed) return null;
  const invite = invites.find((entry) => entry.id === user.inviteId);
  return invite?.status === "active" && !invite.grants.some((grant) => grant.kind === "plex") ? invite : null;
}

function ConfirmRemoval({ user, invites, onClose }: { user: JoinedUser | null; invites: InviteRecord[]; onClose: () => void }) {
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: (id: number) => request<{ state: InvitationsState }>(`/api/invites/users/${id}/remove-access`, { method: "POST", body: "{}" }),
    onSuccess: (result) => {
      queryClient.setQueryData(invitesKey, result.state);
      onClose();
    }
  });
  const close = () => {
    if (remove.isPending) return;
    remove.reset();
    onClose();
  };
  const dialogRef = useModalLifecycle(Boolean(user), close);
  if (!user) return null;
  const link = linkStoppedByRemoval(user, invites);
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && close()}>
      <section ref={dialogRef} className="audit-dialog terminate-dialog" role="dialog" aria-modal="true" aria-labelledby="invite-remove-title" tabIndex={-1}>
        <div className="audit-dialog-header">
          <div className="audit-dialog-title-block">
            <span className="audit-dialog-eyebrow">Joined people</span>
            <h2 id="invite-remove-title">Remove access for {user.name}?</h2>
          </div>
          <button type="button" className="icon-button" onClick={close} aria-label="Close" disabled={remove.isPending}><X size={18} /></button>
        </div>
        <ul className="invite-account-list">
          {user.accounts.filter((account) => account.state !== "removed").map((account) => (
            <li key={account.serverId}>
              <MediaServerIcon kind={account.kind} decorative />
              <span>{account.username ? inviteRemovalText[account.kind](account.username, account.serverName) : `Withdraw the sign-up invite on ${account.serverName}`}</span>
            </li>
          ))}
          {link ? <li><Ban size={15} aria-hidden /><span>{`Revoke ${link.label ?? `invite #${link.id}`}`}</span></li> : null}
        </ul>
        {remove.error ? <p className="panel-message action-error" role="alert">{remove.error.message}</p> : null}
        <div className="terminate-dialog-actions">
          <button type="button" className="secondary" onClick={close} disabled={remove.isPending}>Cancel</button>
          <button type="button" className="danger" onClick={() => remove.mutate(user.id)} disabled={remove.isPending}>
            {remove.isPending ? <LoaderCircle className="is-spinning" size={16} /> : <UserMinus size={16} />}
            Remove access
          </button>
        </div>
      </section>
    </div>
  );
}

function usesText(invite: InviteRecord): string {
  return invite.maxUses === null ? `${invite.uses} used` : `${invite.uses} of ${invite.maxUses}`;
}

function userStatus(user: JoinedUser): { label: string; tone: string } {
  if (user.removedAt) return { label: user.removalReason === "expired" ? "Expired" : "Removed", tone: "pill-info" };
  if (user.joinFailed) return { label: "Join failed", tone: "pill-failed" };
  if (user.accounts.some((account) => account.state === "remove_failed")) return { label: "Removal failed", tone: "pill-failed" };
  return { label: "Active", tone: "pill-completed" };
}

function GetStartedEditor({ text }: { text: string }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(text);
  useEffect(() => setDraft(text), [text]);
  const save = useMutation({
    mutationFn: (value: string) => request<InvitationsState>("/api/invites/get-started", { method: "PUT", body: JSON.stringify({ text: value }) }),
    onSuccess: (state) => queryClient.setQueryData(invitesKey, state)
  });
  return (
    <section className="advanced-settings-section" aria-labelledby="invite-get-started-title">
      <div className="advanced-settings-heading">
        <div>
          <h3 id="invite-get-started-title">Get started page</h3>
          <p>Shown after joining. # heading, - list item, [label](https://…) link.</p>
        </div>
      </div>
      <textarea className="invite-get-started" aria-labelledby="invite-get-started-title" rows={8} maxLength={inviteLimits.getStartedMaxLength} value={draft} onChange={(event) => setDraft(event.target.value)} />
      {save.error ? <p className="panel-message action-error" role="alert">{save.error.message}</p> : null}
      <div className="invite-actions">
        <button type="button" onClick={() => save.mutate(draft)} disabled={save.isPending || draft === text}>
          {save.isPending ? <LoaderCircle className="is-spinning" size={16} /> : <Save size={16} />}
          Save
        </button>
      </div>
    </section>
  );
}

export function InvitesPage() {
  const { can } = useAccess();
  const { timeFormat } = useUserPreferences();
  const queryClient = useQueryClient();
  const allowed = can("invites.manage");
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  const enabled = me.data?.features?.invites === true;
  const invites = useQuery({ queryKey: invitesKey, queryFn: () => request<InvitationsState>("/api/invites"), enabled: allowed && enabled, retry: false });
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<JoinedUser | null>(null);
  const revoke = useMutation({
    mutationFn: (id: number) => request<InvitationsState>(`/api/invites/${id}/revoke`, { method: "POST", body: "{}" }),
    onSuccess: (state) => queryClient.setQueryData(invitesKey, state)
  });

  if (!allowed) return <NotAllowed />;
  if (me.data && !enabled) return <div className="page-stack"><Panel title="Invites" icon={<Ticket size={18} />}><p className="panel-message" role="status">Invites are off on this server.</p></Panel></div>;
  const state = invites.data;
  if (state && state.servers.length === 0) return <div className="page-stack"><MediaServersRequired /></div>;

  return (
    <div className="page-stack">
      <Panel
        title="Invites"
        icon={<Ticket size={18} />}
        actions={state ? <button type="button" onClick={() => setCreating(true)}><Plus size={15} />New invite</button> : null}
      >
        <div className="advanced-settings">
          {invites.isLoading ? <p className="panel-message" role="status"><LoaderCircle className="is-spinning" size={15} /> Loading invites</p> : null}
          {invites.error ? <p className="panel-message action-error" role="alert">{invites.error.message}</p> : null}
          {revoke.error ? <p className="panel-message action-error" role="alert">{revoke.error.message}</p> : null}
          {state && state.invites.length === 0 ? <p className="panel-message">No invites yet.</p> : null}
          {state && state.invites.length > 0 ? (
            <div className="backup-table-scroll">
              <table aria-label="Invites">
                <thead>
                  <tr>
                    <th scope="col">Invite</th>
                    <th scope="col">Servers</th>
                    <th scope="col">Uses</th>
                    <th scope="col">Link expires</th>
                    <th scope="col">Access lasts</th>
                    <th scope="col">Status</th>
                    <th scope="col"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {state.invites.map((invite) => (
                    <tr key={invite.id}>
                      <td><strong>{invite.label ?? `Invite #${invite.id}`}</strong><small className="invite-muted">Created {formatDate(invite.createdAt, timeFormat)}{invite.createdBy ? ` by ${invite.createdBy}` : ""}</small></td>
                      <td>
                        <ul className="invite-account-list">
                          {invite.grants.map((grant) => (
                            <li key={grant.serverId}>
                              <MediaServerIcon kind={grant.kind} decorative />
                              <span>{grant.serverName}<small className="invite-muted">{grant.libraries.map((library) => library.name).join(", ")}</small></span>
                            </li>
                          ))}
                        </ul>
                      </td>
                      <td>{usesText(invite)}</td>
                      <td>{invite.expiresAt ? formatDate(invite.expiresAt, timeFormat) : "Never"}</td>
                      <td>{invite.accountDays ? `${invite.accountDays} day${invite.accountDays === 1 ? "" : "s"}` : "No limit"}</td>
                      <td><span className={`pill ${statusTones[invite.status]}`}>{statusLabels[invite.status]}</span></td>
                      <td className="invite-row-actions">
                        {invite.status === "active" && invite.code ? <CopyButton text={joinLink(invite, state.joinOrigin)} label="Copy link" /> : null}
                        {invite.status === "active" ? (
                          <button type="button" className="secondary" onClick={() => revoke.mutate(invite.id)} disabled={revoke.isPending}><Ban size={15} />Revoke</button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      </Panel>

      {state ? (
        <Panel title="Joined people" icon={<Users size={18} />}>
          <div className="advanced-settings">
            {state.users.length === 0 ? <p className="panel-message">Nobody has joined yet.</p> : (
              <div className="backup-table-scroll">
                <table aria-label="Joined people">
                  <thead>
                    <tr>
                      <th scope="col">Person</th>
                      <th scope="col">Servers</th>
                      <th scope="col">Joined</th>
                      <th scope="col">Access ends</th>
                      <th scope="col">Status</th>
                      <th scope="col"><span className="sr-only">Actions</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.users.map((user) => {
                      const status = userStatus(user);
                      return (
                        <tr key={user.id}>
                          <td><strong>{user.name}</strong>{user.inviteLabel ? <small className="invite-muted">{user.inviteLabel}</small> : null}</td>
                          <td>
                            <ul className="invite-account-list">
                              {user.accounts.map((account) => (
                                <li key={account.serverId}>
                                  <MediaServerIcon kind={account.kind} decorative />
                                  <span>
                                    {account.username ?? "Not signed up yet"}
                                    <small className="invite-muted">{account.serverName}{account.state === "removed" ? " · removed" : account.state === "pending" ? " · waiting" : ""}</small>
                                    {account.error ? <small className="invite-error">{account.error}</small> : null}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </td>
                          <td>{formatDate(user.joinedAt, timeFormat)}</td>
                          <td>{user.removedAt ? formatDate(user.removedAt, timeFormat) : user.expiresAt ? formatDate(user.expiresAt, timeFormat) : "No limit"}</td>
                          <td><span className={`pill ${status.tone}`}>{status.label}</span></td>
                          <td className="invite-row-actions">
                            {!user.removedAt ? <button type="button" className="secondary" onClick={() => setRemoving(user)}><UserMinus size={15} />Remove access</button> : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <GetStartedEditor text={state.getStarted} />
          </div>
        </Panel>
      ) : null}

      <CreateInviteDialog open={creating && Boolean(state)} servers={state?.servers ?? []} joinOrigin={state?.joinOrigin ?? null} onClose={() => setCreating(false)} />
      <ConfirmRemoval user={removing} invites={state?.invites ?? []} onClose={() => setRemoving(null)} />
    </div>
  );
}

