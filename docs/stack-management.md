# Stack management

SRTL Manager can show and control the Docker Compose stacks on its host. You get
status, start, stop, restart and update, an ordered start and stop of the whole
set, and the boot behaviour. It is optional and off by default. Only owners and
admins see it, and every action asks for the password again.

SRTL never gets the Docker socket. A small root helper on the host,
`srtl-stack-helper`, does the work. SRTL talks to it over a Unix socket that only
SRTL's group can open, and authenticates with a secret. The helper acts
only on the stacks in its stack list. SRTL sends a stack's name and one of a
fixed set of actions, never a path, a command or a Compose argument.

Owners and admins edit the stack list in **Settings > Stacks**: add, remove,
reorder and change stacks there. SRTL can only add what the helper itself found
on the host (see [The stack list](#the-stack-list)). The **Stacks** page is where
stacks are started, stopped, updated, and where their logs and figures are.

The same helper also starts the stacks in order at boot, and has a command line
with the same actions.

## What it does

- **Status.** Every stack, its containers, running or stopped, health, image, and
  whether the registry has a newer image for the same tag.
- **Start, stop, restart, update.** Per stack. Update pulls the stack's images,
  runs `docker compose up -d`, and waits for health. It refuses when that would
  apply another setup than the one running (see [What an update applies](#what-an-update-applies)).
  Start, stop and restart never pull or recreate anything.
- **Ordered start and stop.** Start brings SRTL's own stack up first, then the
  gates one by one (see [Order](#order)), then everything else together. Stop goes in reverse
  and leaves SRTL's own stack, and any stack with **Stopped by Stop all** off, running.
- **Boot.**
  - **Auto-start:** on by default. With it off, a boot starts only SRTL and its
    database.
  - **Hold next boot:** the same, for the next boot only. The boot then clears the
    hold.
- **Logs.** The last lines of any container of a stack, or of a systemd stack's
  unit, with a container picker, a refresh button and an optional refresh every
  few seconds. 200 lines by default, 2,000 at most, and at most 512 KiB from the
  end of the log. Reading logs is not an action: no password, no audit entry.
- **CPU and memory.** Per container and per stack: CPU (percent of one core, so
  a busy stack can pass 100%), memory used, and the memory limit when there is
  one. For a systemd stack, its unit's accounting. The host's memory and swap
  use sit at the top. Figures come from one `docker stats --no-stream` call for
  all containers, refreshed every 10 seconds while the page is open.
- **Pause.** While a stack SRTL depends on is down, or is about to be stopped,
  restarted or updated, SRTL pauses its scans, audits, copies, purges and
  restores. A missing mount is then never read as missing files. SRTL also
  checks its [required mounts](required-mounts.md) itself, and shows each one
  next to the stack that provides it.

The helper runs one action at a time for the whole host. A second request, from
the page or the command line, is refused as busy.

## The stack list

The helper keeps the list in `state_dir/stacks.json` (by default
`/var/lib/srtl-stack-helper/stacks.json`), owned by root, mode 600. It orders the
boot from that file without SRTL. Edit it in **Settings > Stacks**; saving asks
for your password again and is recorded in the action audit.

**What can be added.** The helper offers:

- **Compose projects** Docker knows on the host, running or stopped, by the
  `com.docker.compose.project` and `com.docker.compose.project.working_dir`
  labels of their containers. With `allowed_roots` set, only projects whose
  folder is inside one of those folders, once links are followed. A project whose
  folder others can write to is listed but cannot be added (see
  [Compose folders](#compose-folders)). A project with no containers at all
  (never started) is not listed: start it once with `docker compose up -d`.
- **systemd `.mount` and `.automount` units**, except those for the system's own
  folders (`/`, `/boot`, `/dev`, `/home`, `/opt`, `/proc`, `/run`, `/srv`, `/sys`,
  `/tmp`, `/usr`, `/var` and the like, and `/var/lib/docker`).
- **Any unit listed in `extra_units`.** This is the only way to offer a
  `.service`, so SRTL can never stop something like `sshd`.

SRTL picks from that list by an ID the helper gave out. On save the helper checks
every stack again: the ID must be on its list now, or already in the saved list
(so a stack whose project has no containers at the moment stays), and the rules
below must hold. Anything else is refused and the saved list stays as it was.
If two people edit at once, the second save is refused; reload and edit again.

**Each stack:**

| Field | Meaning |
| --- | --- |
| Name | Lowercase letters, digits and dashes, up to 40. What the page and the command line use. Unique. |
| Label | The name shown on the page. |
| Project or unit | A Compose project (kind `compose`) or a systemd unit (kind `systemd`), from the helper's list. Each one at most once. |
| Up when | Compose only. `Healthy` (default): every container running and healthy. `Running`: ignore container health checks. |
| URL check | An `http` or `https` address that must answer 200: a host name, an IPv4 address or an IPv6 address in brackets, with an optional port from 1 to 65535 and path. No user name or password in it. |
| Runs SRTL | The stack SRTL runs in, with its database. Exactly one, and a Compose stack. It starts first, and it is the only stack that starts with auto-start off or a held boot. SRTL can restart and update it but never stop it, and an ordered stop leaves it running. It cannot be a gate. |
| Gate | Start on its own, in order, before anything later. |
| SRTL depends on it | SRTL pauses file work while this is not up. |
| Stopped by Stop all | Off leaves it running on an ordered stop. On by default. |
| Mount checks | Up to 8: a folder, a filesystem type (a regular expression that matches quickly), whether the folder itself must be the mount point, and whether it must not be empty. They only read. |

At most 40 stacks.

**A broken setting stays with its own stack.** A saved URL or mount check the helper
cannot use, from an older helper or an edit by hand, shows on that stack in
Settings > Stacks and on the Stacks page. Correct it there and save. The stack
shows as unknown until then (a broken mount check: starting); every other
stack works as usual. A broken URL check does not stop the boot order either.

### Compose folders

Compose does what a stack's files say as root, so whoever can change those files
is root on the host. The helper therefore runs Compose only where nobody but root
can change:

- the stack's folder and every folder above it;
- its compose files, its `.env`, and compose files they bring in with `include` or
  `extends`, each with the folders above it.

Each must belong to root and be writable by neither its group nor everyone. A
group counts because a group on the host can have ordinary logins in it. Links are
followed, and both the link's place and its target are checked.

A stack that breaks the rule keeps its containers running, and still shows as up,
with what to fix next to it. Start, stop, restart and update from SRTL are refused
until it is fixed, and a new project like that cannot be added. An ordered start or
stop, and the boot, start and stop its existing containers without Compose.

`sudo srtl-stack-helper candidates` lists the first problem of each project. To fix
one, with your own paths:

```bash
sudo chown root:root /opt/docker/media /opt/docker/media/docker-compose.yml /opt/docker/media/.env
sudo chmod go-w /opt/docker /opt/docker/media /opt/docker/media/docker-compose.yml /opt/docker/media/.env
```

Data folders inside the stack's folder may stay as they are. After this you edit
the compose files with `sudo`.

The check finds `include` and `extends` files that are named literally. It does not
look at files a name builds from variables, `env_file` files, build folders, or
what the containers mount. Keep those root's too.

### What an update applies

Compose records on every container which project, folder and files it was
started with. Before an update, the helper compares that with what it would use
itself: the default compose files in the stack's folder, or `COMPOSE_FILE` from its
`.env`, and the project name from the files or `COMPOSE_PROJECT_NAME`. When they
differ, for example because the stack was started with `-f` or `-p`, it changes
nothing and says what differs. The same goes for a start that would create missing
containers.

To make them match, either:

- put `COMPOSE_FILE=docker-compose.yml:extra.yml` and, if you use `-p`,
  `COMPOSE_PROJECT_NAME=name` in the `.env` of the stack's folder; or
- start the stack once by hand with the files you want:
  `docker compose up -d --force-recreate`.

A stack started with `--env-file` cannot be updated from SRTL. Move those values
into the folder's `.env`.

**From a 1.x config.** Helper 1.x listed the stacks as `[[stack]]` tables in
`config.toml`. On its first start, helper 2 copies them into `stacks.json` once
and logs `imported N stacks from ... into ...`. After that it ignores them, and
`validate-config` and the helper's start say so while they are still there. Delete
them from `config.toml` whenever you like.

**By hand.** `stacks.json` keeps each stack with the old `[[stack]]` keys: `name`,
`label`, `kind`, `dir` or `unit`, `self`, `gate`, `srtl_depends`, `down_all`,
`health`, `url`, `mounts` (`path`, `fstype`, `mountpoint`, `not_empty`), plus
`project`. Root may edit it; the same rules apply. The running
helper picks up a change to the file on its next request. If the file cannot be
read, it keeps the list it has and logs why; `validate-config` exits 78.

## Order

The helper starts the stacks in list order.

- **SRTL's own stack** (Runs SRTL) starts first, wherever it is in the list.
  It depends on nothing, and nothing waits for it: SRTL pauses its own file work
  until its [required mounts](required-mounts.md) are up. Its page is then there
  to start whatever does not come up.
- **Gates** start on their own, one after the other. Nothing later
  starts until the gate is up. If a gate never comes up, the stacks after it stay
  down.
- **The rest** start together once every gate is up. Each is checked on its own,
  and one that never gets healthy is reported without holding back the others.

A stack counts as up when every container is running and healthy. A container
without a health check counts once it is running, and so does any container when
the stack's Up when is `Running`. A one-shot container that exited with code
0 and has restart policy `no` also counts: a database migration, for example. Mount checks
and a URL check, when configured, must pass as well.

Boot and ordered start only start existing containers (`docker compose start`).
They never pull, create or recreate one. A start from the page or the command
line also creates containers that are missing (`up -d --no-recreate --pull never`).

## The pause

SRTL pauses for the stacks marked **SRTL depends on it**. Mark the stacks
that provide your library roots: the NAS mount, a remote mount, and so on. A
stack whose mount checks cover one of SRTL's
[required mounts](required-mounts.md) counts too.

- **Before SRTL stops, restarts or updates such a stack,** or stops everything, it
  first records a pause. It then waits until running file work has stepped back:
  at least 2.5 seconds, at most 90. If the work does not pause in time, nothing
  is changed and the page says so. The pause ends when the helper reports the
  action finished. It also runs out on its own after 30 minutes.
- **While a depended stack is not up,** for any reason, the worker claims no file
  work. It also checks running jobs twice a second.
- **A running job that has to pause** is stopped and requeued, with the event
  "Remote mount is down; job paused and requeued until it is back". It is not
  failed or cancelled. Copies keep their completed files and resume where they
  stopped.
- **If the helper is installed but does not answer, or refuses SRTL's secret,**
  SRTL cannot tell whether its storage is up, so it pauses too.
- **If the helper was never set up** (no socket), nothing is paused for it.
- **While a required mount is down,** SRTL pauses the same way, from its own
  check, with or without the helper. See [Required mounts](required-mounts.md).

Paused job types:

- scans and audits;
- copies, partial-copy discards, broken-link cleanup;
- orphan purges and restores;
- path migrations;
- Radarr and Sonarr disk checks;
- the background file header check.

Watch sync and database backups go on.

Before a stop, restart or update, the page also shows how many copies are running
and how many streams are playing in Now Playing.

## Install

Linux host, Python 3.11 or newer, Docker with Compose v2, systemd. From SRTL's
folder (the one with `docker-compose.yml` and `.env`), replace `VERSION` with
SRTL's version (Settings > About) and run:

```bash
curl -fsSL https://github.com/ramphex/SRTL-Manager/releases/download/vVERSION/install-stack-helper.sh | sudo sh
```

To read the installer first, download it, read it, then run it:

```bash
curl -fsSLO https://github.com/ramphex/SRTL-Manager/releases/download/vVERSION/install-stack-helper.sh
sudo sh install-stack-helper.sh
```

It asks for SRTL's folder, with the current folder as the default, and on a first
install for the folders whose Compose projects SRTL may manage (`allowed_roots`).
The default is the folder SRTL's own folder is in: `/opt/docker` for
`/opt/docker/srtl`. To answer up front, add options after `sudo sh`:

```bash
... | sudo sh -s -- --srtl-dir /opt/docker/srtl --allowed-roots /opt/docker,/srv/stacks
```

Without a terminal, or with `--yes`, it asks nothing and uses the defaults.

The installer:

1. downloads `srtl-stack-helper` from the same release and checks it against the
   release's `SHA256SUMS`. If they differ it stops and installs nothing;
2. installs the helper as `/usr/local/sbin/srtl-stack-helper`, its config in
   `/etc/srtl-stack-helper/config.toml` with `socket_group` set to `SRTL_GID` from
   SRTL's `.env`, two new secrets (see [Security](#security)), and
   `srtl-stack-helper.service`, which it starts;
3. adds `docker-compose.stacks.yml` to SRTL's folder. It gives SRTL's `api` and
   `worker` the socket and a secret each. SRTL's own compose files are not touched;
4. sets three lines in SRTL's `.env`: `COMPOSE_FILE` (your compose files plus
   `docker-compose.stacks.yml`), `SRTL_STACKS=true` and
   `SRTL_STACK_HELPER_SECRET_FILE`;
5. runs `docker compose up -d` in SRTL's folder.

It prints each change, and each Compose project SRTL will not be able to manage,
with the reason. Before it changes a file, it backs that file up:
`.env.pre-stack-helper-<time>` sits next to `.env`, and system files go in
`/var/lib/srtl-stack-helper/backups`. Only root can read the backups. You can run it
again at any time: it changes
only what differs, and it keeps the config and the secrets it finds. It never turns
on the ordered start at boot (see [Ordered start at boot](#ordered-start-at-boot)).

Then, in **Settings > Stacks**, add your stacks in start order, and mark the one
SRTL runs in as **Runs SRTL**. `sudo srtl-stack-helper candidates` lists what SRTL
can add. To change the folders later:

```bash
sudo srtl-stack-helper setup --allowed-roots /opt/docker,/srv/stacks
```

The worker needs the socket too: it pauses file work while a stack is down. Set
[`SRTL_REQUIRED_MOUNTS`](required-mounts.md) as well, so SRTL checks the mounts
themselves.

### Update

SRTL compares the helper's version with the one in its own release. When the
helper is behind, the Stacks page and Settings > Stacks say so. If the helper can
update itself, they also show an **Update helper** button. It asks for the password
again and is recorded in the action audit. On the host, the same is:

```bash
sudo srtl-stack-helper self-update VERSION
```

`VERSION` is SRTL's version. Without it, `self-update` takes the latest stable
release. Either way, the helper downloads only from this repository's releases,
checks the file against that release's `SHA256SUMS`, and keeps the old file in
`/var/lib/srtl-stack-helper/backups`. Then it restarts through systemd. SRTL sends
only its version, never an address or a file. The helper refuses a release
that is not published, a file that does not match, and an older helper. The
button waits while a scan, copy or purge runs, because SRTL holds file work while
the helper restarts.

A helper from before 2.0.0 cannot update itself: run the installer of SRTL's
release again. SRTL shows that line. Everything else in SRTL keeps working with
an old helper; only Settings > Stacks waits for the update.

`srtl-stack-helper version` prints the helper's version and protocol.

**From helper 2.0 to 2.1.** After the update, run this once on the host:

```bash
sudo srtl-stack-helper setup
```

Helper 2.0 gave SRTL's worker the same secret as its `api`. `setup` makes the
status-only secret, gives it to the worker, and runs `docker compose up -d` in SRTL's
folder. Everything keeps working before you run it; the Stacks page shows
the command until you have. Running the installer of the new release does both steps in one.
Your config stays as it is. If its `allowed_roots` is empty, `setup` says how
to limit it.

If a stack was saved with a URL check helper 2.0 cannot read, its status fails, so
the **Update helper** button fails too. Use `self-update` or the installer on the
host; the stack can then be repaired in Settings.

### Ordered start at boot

Optional. The helper can start the stacks in order at boot. For that, Docker must
stop starting containers by itself, or it starts them all at once before the
helper can order them:

```bash
sudo srtl-stack-helper boot enable
```

It reads `docker.service`, finds the line that starts `dockerd`, checks that this
Docker still accepts the `--restart` flag, and writes a drop-in that adds
`--restart=false` to that line
(`/etc/systemd/system/docker.service.d/zz-srtl-no-autostart.conf`). It also
installs and enables `srtl-stack-boot.service`. Nothing restarts now: the change
takes effect at the next boot. A container that crashes is still restarted by its
restart policy.

```bash
sudo srtl-stack-helper boot status     # on or off, and whether the drop-in still matches docker.service
sudo srtl-stack-helper boot disable    # removes the drop-in and the boot service
```

Run `boot enable` again after a Docker upgrade changes `docker.service`;
`boot status` says when that is needed.

SRTL starts first, before its mounts, so its containers must see a mount that
appears later, and neither `api` nor `worker` may wait for the mounts in its
`command`. See
[Mounts that come up after SRTL](required-mounts.md#mounts-that-come-up-after-srtl).

### Uninstall

```bash
sudo srtl-stack-helper uninstall
```

It undoes the installer and `boot enable`:

- it takes the three lines out of SRTL's `.env` (or puts back what they were
  before), removes `docker-compose.stacks.yml` and runs `docker compose up -d`;
- it removes the boot drop-in, both services, the config, the secrets, the state
  folder and the helper itself.

`--keep-settings` keeps the config and the stack list. `--srtl-dir` names SRTL's
folder when the installer did not record it. The backups in SRTL's folder stay.
If you used another tool for the boot order before, enable it again.

### Manual install

The same steps without the installer. The files are in
[`host/stack-helper/`](../host/stack-helper/):

```bash
install -m 0755 host/stack-helper/srtl-stack-helper /usr/local/sbin/srtl-stack-helper
install -d -m 0750 /etc/srtl-stack-helper
install -m 0640 host/stack-helper/config.example.toml /etc/srtl-stack-helper/config.toml   # set socket_group to SRTL_GID, and allowed_roots
( umask 027; for name in secret status-secret; do openssl rand -base64 48 | tr -d '\n' > /etc/srtl-stack-helper/$name; done )
chown root:"$SRTL_GID" /etc/srtl-stack-helper/secret /etc/srtl-stack-helper/status-secret
install -m 0644 host/stack-helper/srtl-stack-helper.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now srtl-stack-helper.service
srtl-stack-helper validate-config
```

Give SRTL's `api` and `worker` services
`/run/srtl-stack-helper:/run/srtl-stack-helper:ro`. Give `api`
`/etc/srtl-stack-helper/secret:/run/secrets/srtl-stack-helper:ro` and `worker`
`/etc/srtl-stack-helper/status-secret:/run/secrets/srtl-stack-helper:ro`. Set
`SRTL_STACKS=true` and
`SRTL_STACK_HELPER_SECRET_FILE=/run/secrets/srtl-stack-helper` in `.env`, then
run `docker compose up -d`. `srtl-stack-helper setup --srtl-dir /path/to/srtl` does
the same from an installed helper.

For the ordered start at boot by hand, install
[`srtl-stack-boot.service`](../host/stack-helper/srtl-stack-boot.service) and a
drop-in like [`docker-no-autostart.conf`](../host/stack-helper/docker-no-autostart.conf),
whose `ExecStart` must be your `docker.service` line with `--restart=false` added.

## Config

`/etc/srtl-stack-helper/config.toml` holds the helper's own settings; the stacks
are in [the stack list](#the-stack-list). Unknown keys are refused, so a typo is an
error, not a silent default. See
[`config.example.toml`](../host/stack-helper/config.example.toml).

**`[helper]`**

| Key | Default | Meaning |
| --- | --- | --- |
| `socket` | `/run/srtl-stack-helper/helper.sock` | The socket. Its folder is created 0750 root:`socket_group` and never removed. |
| `socket_group` | none | Group name or number allowed to open the socket: SRTL's `SRTL_GID`. |
| `secret_file` | `/etc/srtl-stack-helper/secret` | The secret for SRTL's `api`: every action. At least 32 characters. The helper refuses to serve if others can read it. |
| `status_secret_file` | `status-secret` beside `secret_file` | The secret for SRTL's `worker`: reading the status, nothing else. The same rules. |
| `state_dir` | `/var/lib/srtl-stack-helper` | The stack list, boot settings, the update check results, the lock. |
| `allowed_roots` | `[]` | Folders. Only Compose projects inside one of them, links followed, can be added from SRTL. `setup` fills it in. Empty: any project Docker knows. |
| `extra_units` | `[]` | `.service`, `.mount` or `.automount` units SRTL may add on top of the mount units systemd lists. |
| `docker`, `systemctl`, `journalctl`, `find` | `/usr/bin/...` | Full paths. `validate-config` checks they exist. |
| `meminfo` | `/proc/meminfo` | Where the host's memory and swap figures come from. |
| `step_limit` | `600` | Seconds one stack may take to come up in an ordered start. |
| `poll` | `5` | Seconds between checks. |
| `retry_start` | `30` | Seconds between attempts to start something still down. |
| `io_timeout` | `20` | Seconds one read of a mount may take. A dead NFS or network mount can hang forever. |
| `stop_timeout` | `60` | Seconds `docker compose stop` gives each container. |
| `update_check_hours` | `6` | Hours between checks for newer images. `0` turns the automatic check off. |
| `keep_as_before` | `[]` | Containers outside every stack that start at boot only if they were running when the machine went down. |

## Command line

```
srtl-stack-helper status [--json]
srtl-stack-helper check                    read-only; exit 1 if any check fails
srtl-stack-helper start|stop|restart|update STACK
srtl-stack-helper up-all                   ordered start
srtl-stack-helper down-all                 ordered stop
srtl-stack-helper boot                     what srtl-stack-boot.service runs
srtl-stack-helper boot enable|disable|status
                                           the ordered start at boot and Docker's drop-in
srtl-stack-helper autostart [on|off]
srtl-stack-helper hold-next-boot [on|off]
srtl-stack-helper check-updates
srtl-stack-helper logs STACK [--container NAME] [--lines N]
                                           read-only; N is 1 to 2000, default 200
srtl-stack-helper stats [--json]           read-only; CPU and memory, host memory and swap
srtl-stack-helper stacks [--json]          the stack list, in start order
srtl-stack-helper candidates [--json]      read-only; what the stack list may hold
srtl-stack-helper validate-config          the config, the secrets, the stack list
srtl-stack-helper version
srtl-stack-helper setup [--srtl-dir DIR] [--allowed-roots DIRS] [--yes]
                                           what the installer runs; safe to run again
srtl-stack-helper self-update [VERSION]    the helper of an SRTL release, sha256 checked
srtl-stack-helper uninstall [--keep-settings]
```

`logs` prints times in the host's time zone.

Exit codes:

- `64`: unknown stack;
- `75`: another action is running;
- `78`: a config or secret problem, or a saved stack with a broken setting.

Every action is logged to the journal: `journalctl -u srtl-stack-helper` for
actions from SRTL, and `journalctl -u srtl-stack-boot` for the boot.

## Security

- The helper runs as root, so treat its config like any root-owned file. SRTL
  cannot change it. SRTL can change the stack list, but only within what the
  config allows (`allowed_roots`, `extra_units`, the mount units systemd lists):
  it picks projects and units by the helper's own IDs, and every other field is
  a name, a label, a flag, an `http` or `https` URL, or a read-only mount check.
- **Compose folders.** The helper runs Compose only on files that nobody but root can
  change. See [Compose folders](#compose-folders).
- **Two secrets.** SRTL's `api` has the full one. Its `worker`, which reads media files
  and talks to other services, has one that only reads the status. Both are files
  only root and `SRTL_GID` can read.
- **Socket.** Mode 0660, root:`socket_group`. The helper logs the peer process of
  every connection that acts or is refused.
  - Each connection gets one request of at most 256 KiB (a whole stack list),
    and 5 seconds in all to send it. When 32 connections are still sending, the oldest
    is dropped for a new one, so slow clients cannot shut SRTL out.
  - The secret is checked first, in constant time. Then the request must match
    one action exactly: unknown fields, unknown stacks and unknown actions are
    refused.
  - **Logs** take only a stack name, a line count from 1 to 2,000, and
    optionally a container name, which must be one of that stack's own
    containers (or its unit). The helper keeps at most 512 KiB from the end of
    the output and strips terminal colour and control codes.
- **SRTL side.**
  - The routes sit under `/api/stacks`. They exist only with `SRTL_STACKS=true`
    and need the `stacks.manage` permission: owners and admins.
  - Every action, boot change and stack list save needs the account's password again. Reading
    logs and CPU and memory figures does not. A wrong
    password is recorded in Settings > User settings > Security activity.
  - Actions are rate limited and recorded in the action audit.
- **Updates.** The newer-image check asks each image's registry anonymously for
  the tag's digest. It sends no credentials. Private images show as unknown.
- **The helper's own updates.** The address is fixed in the helper: this
  repository's GitHub releases, over https. SRTL can only name a release version.
  The helper checks the download against the release's `SHA256SUMS` and that it
  compiles, refuses an older helper, keeps the old file, and only then replaces
  itself. The release workflow builds those files from the tagged commit. Signing
  them is not done yet.
- **Behind a reverse proxy,** block `/api/stacks` from the internet. See
  [Reverse proxy](reverse-proxy.md).

## When something goes wrong

**The page says the helper is not set up.** SRTL found no socket, or may not open
it.

- `docker compose exec api ls -l /run/srtl-stack-helper /run/secrets` should show
  `helper.sock` and the secret.
- `socket_group` must equal `SRTL_GID`.

**The page says the helper is not answering.** The socket is there but nothing
answers: `systemctl status srtl-stack-helper`. SRTL pauses file work until it
answers again.

**Settings > Stacks says the helper needs updating.** See [Update](#update).

**The update or the installer says the release is not published.** Releases before
the one that brought the installer have no helper attached. Use a newer release,
or the [manual install](#manual-install).

**A start, stop, restart or update is refused because a folder can be written to.**
See [Compose folders](#compose-folders).

**An update is refused because the containers were started with something else.**
See [What an update applies](#what-an-update-applies).

**File work is paused because SRTL cannot read the helper's status.** The socket is
there, but SRTL's secret file is missing, unreadable, or not one the helper
knows. `sudo srtl-stack-helper setup` puts the right one in each container.

**A project is missing from the list SRTL offers.** It has no containers yet, or
its folder is outside `allowed_roots`. `srtl-stack-helper candidates` shows what
the helper finds.

**A stack shows as starting forever.** `srtl-stack-helper check` names the
container or check that fails: a health check, a mount, a URL.

**An ordered start stopped at a gate.** The log names what the gate waited for.
Fix it, then run `srtl-stack-helper up-all`. Running it again only starts what
is still down.
