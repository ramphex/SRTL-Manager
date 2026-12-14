import { useEffect, useState, type FormEvent } from "react";
import {
  inviteServerLabels,
  jellyfinPasswordLimits,
  jellyfinUsernamePattern,
  type InviteServerKind,
  type JoinInvite,
  type JoinPlexStart,
  type JoinPlexStatus,
  type JoinResult
} from "../../shared/invitations";
import { MediaServerIcon } from "../serverIcons";
import { GetStarted } from "./getStarted";

class JoinApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function post<T>(path: string, body: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), credentials: "omit", cache: "no-store" });
  } catch {
    throw new JoinApiError("Could not reach the server. Check your connection and try again.", 0);
  }
  const data = await response.json().catch(() => null) as { error?: string } | null;
  if (!response.ok) throw new JoinApiError(data?.error ?? "Something went wrong. Try again.", response.status);
  return data as T;
}

/** The code from /join/<code>. */
export function codeFromPath(pathname: string): string {
  const match = /^\/join\/([^/?#]+)\/?$/.exec(pathname);
  return match ? decodeURIComponent(match[1]!) : "";
}

type PlexSignIn =
  | { state: "idle" }
  | { state: "waiting"; ticket: string; authUrl: string }
  | { state: "done"; ticket: string; username: string };

const pollMs = 2_000;

function PlexStep({ code, signIn, onChange, disabled }: { code: string; signIn: PlexSignIn; onChange: (next: PlexSignIn) => void; disabled: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    if (signIn.state !== "waiting") return;
    let stopped = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const status = await post<JoinPlexStatus>("/api/join/plex/check", { code, ticket: signIn.ticket });
        if (stopped) return;
        if (status.status === "authorized") { onChange({ state: "done", ticket: signIn.ticket, username: status.username }); return; }
        if (status.status === "expired") { setError("The Plex sign-in expired. Try again."); onChange({ state: "idle" }); return; }
      } catch (failure) {
        if (stopped) return;
        if (failure instanceof JoinApiError && failure.status !== 0 && failure.status !== 429) { setError(failure.message); onChange({ state: "idle" }); return; }
      }
      timer = window.setTimeout(() => void poll(), pollMs);
    };
    timer = window.setTimeout(() => void poll(), pollMs);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [code, signIn, onChange]);

  const start = async () => {
    setError(null);
    setStarting(true);
    // Opened before the request so the browser treats it as part of the tap and does not block it.
    const popup = window.open("", "_blank");
    try {
      const started = await post<JoinPlexStart>("/api/join/plex", { code });
      if (popup) {
        popup.opener = null;
        popup.location.href = started.authUrl;
      }
      onChange({ state: "waiting", ticket: started.ticket, authUrl: started.authUrl });
    } catch (failure) {
      popup?.close();
      setError(failure instanceof Error ? failure.message : "Could not start the Plex sign-in.");
    } finally {
      setStarting(false);
    }
  };

  return (
    <section className="join-step" aria-labelledby="join-plex-title">
      <h2 id="join-plex-title"><MediaServerIcon kind="plex" size={18} decorative />Plex</h2>
      {signIn.state === "done" ? (
        <p className="join-done">Signed in as <strong>{signIn.username}</strong></p>
      ) : signIn.state === "waiting" ? (
        <>
          <p className="join-waiting" role="status">Waiting for Plex…</p>
          <a className="join-link" href={signIn.authUrl} target="_blank" rel="noopener noreferrer">Open the Plex sign-in again</a>
        </>
      ) : (
        <button type="button" className="join-button join-plex" onClick={() => void start()} disabled={disabled || starting}>{starting ? "Opening Plex…" : "Sign in with Plex"}</button>
      )}
      {error ? <p className="join-error" role="alert">{error}</p> : null}
    </section>
  );
}

interface JellyfinDraft { username: string; password: string; confirm: string }

function jellyfinProblem(draft: JellyfinDraft): string | null {
  if (!draft.username) return null;
  if (!jellyfinUsernamePattern.test(draft.username)) return "Use letters, digits, dots, dashes, underscores or @, starting with a letter or digit.";
  if (draft.password && draft.password.length < jellyfinPasswordLimits.min) return `Use at least ${jellyfinPasswordLimits.min} characters for the password.`;
  if (draft.confirm && draft.confirm !== draft.password) return "The passwords do not match.";
  return null;
}

function JellyfinStep({ draft, onChange, disabled }: { draft: JellyfinDraft; onChange: (next: JellyfinDraft) => void; disabled: boolean }) {
  const problem = jellyfinProblem(draft);
  return (
    <section className="join-step" aria-labelledby="join-jellyfin-title">
      <h2 id="join-jellyfin-title"><MediaServerIcon kind="jellyfin" size={18} decorative />Jellyfin</h2>
      <label className="join-field">
        <span>Username</span>
        <input autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={64} value={draft.username} disabled={disabled} onChange={(event) => onChange({ ...draft, username: event.target.value.trim() })} />
      </label>
      <label className="join-field">
        <span>Password</span>
        <input type="password" autoComplete="new-password" maxLength={jellyfinPasswordLimits.max} value={draft.password} disabled={disabled} onChange={(event) => onChange({ ...draft, password: event.target.value })} />
      </label>
      <label className="join-field">
        <span>Confirm password</span>
        <input type="password" autoComplete="new-password" maxLength={jellyfinPasswordLimits.max} value={draft.confirm} disabled={disabled} onChange={(event) => onChange({ ...draft, confirm: event.target.value })} />
      </label>
      {problem ? <p className="join-hint" role="status">{problem}</p> : null}
    </section>
  );
}

/** Every server kind needs its own step here; a new kind fails to compile until it has one. */
function unknownKind(kind: never): null {
  void kind;
  return null;
}

function jellyfinReady(draft: JellyfinDraft): boolean {
  return jellyfinUsernamePattern.test(draft.username) && draft.password.length >= jellyfinPasswordLimits.min && draft.password === draft.confirm;
}

function Joined({ result }: { result: JoinResult }) {
  return (
    <>
      <h1>You're in</h1>
      <ul className="join-accounts">
        {result.accounts.map((account) => (
          <li key={account.kind}>
            <MediaServerIcon kind={account.kind} size={16} decorative />
            <span>{inviteServerLabels[account.kind]}{account.username ? <>: <strong>{account.username}</strong></> : null}</span>
            {account.url ? <a className="join-link" href={account.url} target="_blank" rel="noopener noreferrer">Finish signing up</a>
              : account.pending ? <small>Accept the invite in {inviteServerLabels[account.kind]} to finish.</small> : null}
          </li>
        ))}
      </ul>
      <GetStarted text={result.getStarted} />
    </>
  );
}

export function JoinPage() {
  const code = codeFromPath(window.location.pathname);
  const [invite, setInvite] = useState<JoinInvite | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [plex, setPlex] = useState<PlexSignIn>({ state: "idle" });
  const [jellyfin, setJellyfin] = useState<JellyfinDraft>({ username: "", password: "", confirm: "" });
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [result, setResult] = useState<JoinResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    post<JoinInvite>("/api/join/invite", { code })
      .then((value) => { if (!cancelled) setInvite(value); })
      .catch((failure: unknown) => { if (!cancelled) setLoadError(failure instanceof Error ? failure.message : "This invite link is not valid."); });
    return () => { cancelled = true; };
  }, [code]);

  const needs = (kind: InviteServerKind) => invite?.servers.includes(kind) ?? false;
  const ready = Boolean(invite) && (!needs("plex") || plex.state === "done") && (!needs("jellyfin") || jellyfinReady(jellyfin));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const joined = await post<JoinResult>("/api/join", {
        code,
        ...(needs("plex") && plex.state === "done" ? { plexTicket: plex.ticket } : {}),
        ...(needs("jellyfin") ? { jellyfin: { username: jellyfin.username, password: jellyfin.password } } : {})
      });
      setResult(joined);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "Something went wrong. Try again.";
      setSubmitError(message);
      if (/Plex sign-in expired/.test(message)) setPlex({ state: "idle" });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="join-shell">
      <div className="join-card">
        {result ? <Joined result={result} /> : loadError ? (
          <>
            <h1>Join</h1>
            <p className="join-error" role="alert">{loadError}</p>
          </>
        ) : !invite ? (
          <p className="join-waiting" role="status">Loading…</p>
        ) : (
          <form onSubmit={(event) => void submit(event)} noValidate>
            <h1>Join</h1>
            {invite.servers.map((kind) => {
              switch (kind) {
                case "plex": return <PlexStep key={kind} code={code} signIn={plex} onChange={setPlex} disabled={submitting} />;
                case "jellyfin": return <JellyfinStep key={kind} draft={jellyfin} onChange={setJellyfin} disabled={submitting} />;
                default: return unknownKind(kind);
              }
            })}
            {submitError ? <p className="join-error" role="alert">{submitError}</p> : null}
            <button type="submit" className="join-button" disabled={!ready || submitting}>{submitting ? "Joining…" : "Join"}</button>
          </form>
        )}
      </div>
    </main>
  );
}
