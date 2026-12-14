# Stack management

SRTL Manager can show and control the Docker Compose stacks on its host. You get
status, start, stop, restart and update, an ordered start and stop of the whole
set, and the boot behaviour. It is optional and off by default. Only owners and
admins see it, and every action asks for the password again.

SRTL never gets the Docker socket. A small root helper on the host,
`srtl-stack-helper`, does the work. SRTL talks to it over a Unix socket that only
SRTL's group can open, and authenticates with a shared secret. The helper acts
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
  runs `docker compose up -d`, and waits for health. Start, stop and restart never
  pull or recreate anything.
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
  folder is inside one of those folders. A project with no containers at all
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
| URL check | An `http` or `https` address that must answer 200. |
| Runs SRTL | The stack SRTL runs in, with its database. Exactly one, and a Compose stack. It starts first, and it is the only stack that starts with auto-start off or a held boot. SRTL can restart and update it but never stop it, and an ordered stop leaves it running. It cannot be a gate. |
| Gate | Start on its own, in order, before anything later. |
| SRTL depends on it | SRTL pauses file work while this is not up. |
| Stopped by Stop all | Off leaves it running on an ordered stop. On by default. |
| Mount checks | Up to 8: a folder, a filesystem type (a regular expression), whether the folder itself must be the mount point, and whether it must not be empty. They only read. |

At most 40 stacks.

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
- **If the helper is installed but does not answer,** SRTL cannot tell whether
  its storage is up, so it pauses too.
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

Linux host, root, Python 3.11 or newer, Docker with Compose v2, systemd. The files
are in [`host/stack-helper/`](../host/stack-helper/) in this repository.

1. Install the helper and its config:

   ```bash
   install -m 0755 host/stack-helper/srtl-stack-helper /usr/local/sbin/srtl-stack-helper
   install -d -m 0750 /etc/srtl-stack-helper
   install -m 0640 host/stack-helper/config.example.toml /etc/srtl-stack-helper/config.toml
   ```

   In `/etc/srtl-stack-helper/config.toml`, set `socket_group` to your
   `SRTL_GID`, and `allowed_roots` if SRTL should only see the projects in
   certain folders. The stacks come later, from SRTL.

2. Create the shared secret, readable by root and `SRTL_GID` only:

   ```bash
   ( umask 027; openssl rand -base64 48 | tr -d '\n' > /etc/srtl-stack-helper/secret )
   chown root:"$SRTL_GID" /etc/srtl-stack-helper/secret
   chmod 0640 /etc/srtl-stack-helper/secret
   srtl-stack-helper validate-config
   srtl-stack-helper check
   ```

   `check` is read-only. It runs every check once and reports each one.
   `srtl-stack-helper candidates` lists what SRTL will be able to add.

3. Start the helper:

   ```bash
   install -m 0644 host/stack-helper/srtl-stack-helper.service /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable --now srtl-stack-helper.service
   ```

4. Give SRTL's `api` and `worker` services the socket folder and the secret.
   Add these to both in `docker-compose.override.yml`:

   ```yaml
   services:
     api:
       volumes:
         - /run/srtl-stack-helper:/run/srtl-stack-helper:ro
         - /etc/srtl-stack-helper/secret:/run/secrets/srtl-stack-helper:ro
     worker:
       volumes:
         - /run/srtl-stack-helper:/run/srtl-stack-helper:ro
         - /etc/srtl-stack-helper/secret:/run/secrets/srtl-stack-helper:ro
   ```

   Then, in `.env`:

   ```
   SRTL_STACKS=true
   SRTL_STACK_HELPER_SECRET_FILE=/run/secrets/srtl-stack-helper
   ```

   Apply it with `docker compose up -d`. **Stacks** appears in the sidebar for
   owners and admins, and under Settings.

   In **Settings > Stacks**, add your stacks in start order, and mark the one
   SRTL runs in as **Runs SRTL**.

   The worker needs the socket too: it pauses file work while a stack is down.
   Set [`SRTL_REQUIRED_MOUNTS`](required-mounts.md) as well, so SRTL checks the
   mounts themselves.

5. Optional: let the helper start the stacks at boot. Docker must then stop
   starting containers by itself, or it starts them all at once before the
   helper can order them:

   ```bash
   install -D -m 0644 host/stack-helper/docker-no-autostart.conf /etc/systemd/system/docker.service.d/no-autostart.conf
   install -m 0644 host/stack-helper/srtl-stack-boot.service /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable srtl-stack-boot.service
   ```

   Read `docker-no-autostart.conf` before installing it. Its `ExecStart` line must
   match your distribution's `docker.service`, with `--restart=false` added.
   A container that crashes is still restarted by its restart policy.

   SRTL starts first, before its mounts, so its containers must see a mount
   that appears later, and neither `api` nor `worker` may wait for the mounts
   in its `command`. See
   [Mounts that come up after SRTL](required-mounts.md#mounts-that-come-up-after-srtl).

### Update

SRTL compares the helper's version with the one it needs. When the helper is too
old, the Stacks page and Settings > Stacks show the installed and the needed
version, and one line that updates it from this SRTL release. Run it as root on
the host:

```bash
sudo curl -fsSL -o /usr/local/sbin/srtl-stack-helper https://raw.githubusercontent.com/ramphex/SRTL-Manager/vVERSION/host/stack-helper/srtl-stack-helper && sudo systemctl restart srtl-stack-helper
```

`VERSION` is SRTL's own version (Settings > About). From a copy of this
repository, the same is:

```bash
install -m 0755 host/stack-helper/srtl-stack-helper /usr/local/sbin/srtl-stack-helper
systemctl restart srtl-stack-helper
```

`srtl-stack-helper version` prints the helper's version and protocol. Everything
else in SRTL keeps working with an old helper; only Settings > Stacks waits for
the update. Helper 2 still answers an older SRTL.

### Uninstall

```bash
systemctl disable --now srtl-stack-boot.service srtl-stack-helper.service
rm /etc/systemd/system/srtl-stack-boot.service /etc/systemd/system/srtl-stack-helper.service
rm /etc/systemd/system/docker.service.d/no-autostart.conf   # only if you installed it
systemctl daemon-reload
rm -r /usr/local/sbin/srtl-stack-helper /etc/srtl-stack-helper /var/lib/srtl-stack-helper
```

Remove `SRTL_STACKS` and the two volume lines from SRTL, then run
`docker compose up -d`. If you used another tool for the boot order before, enable it
again. With `SRTL_STACKS` off, SRTL has no Stacks page, no `/api/stacks` routes,
and no pause tied to the helper.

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
| `secret_file` | `/etc/srtl-stack-helper/secret` | At least 32 characters. The helper refuses to serve if others can read it. |
| `state_dir` | `/var/lib/srtl-stack-helper` | The stack list, boot settings, the update check results, the lock. |
| `allowed_roots` | `[]` | Folders. Only Compose projects inside one of them can be added from SRTL. Empty: any project Docker knows. |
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
srtl-stack-helper autostart [on|off]
srtl-stack-helper hold-next-boot [on|off]
srtl-stack-helper check-updates
srtl-stack-helper logs STACK [--container NAME] [--lines N]
                                           read-only; N is 1 to 2000, default 200
srtl-stack-helper stats [--json]           read-only; CPU and memory, host memory and swap
srtl-stack-helper stacks [--json]          the stack list, in start order
srtl-stack-helper candidates [--json]      read-only; what the stack list may hold
srtl-stack-helper validate-config          the config, the secret, the stack list
srtl-stack-helper version
```

`logs` prints times in the host's time zone.

Exit codes:

- `64`: unknown stack;
- `75`: another action is running;
- `78`: a config or secret problem.

Every action is logged to the journal: `journalctl -u srtl-stack-helper` for
actions from SRTL, and `journalctl -u srtl-stack-boot` for the boot.

## Security

- The helper runs as root, so treat its config like any root-owned file. SRTL
  cannot change it. SRTL can change the stack list, but only within what the
  config allows (`allowed_roots`, `extra_units`, the mount units systemd lists):
  it picks projects and units by the helper's own IDs, and every other field is
  a name, a label, a flag, an `http` or `https` URL, or a read-only mount check.
- **Socket.** Mode 0660, root:`socket_group`. The helper logs the peer process of
  every connection.
  - Each connection gets one request of at most 256 KiB (a whole stack list),
    and a 10-second timeout.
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

**A project is missing from the list SRTL offers.** It has no containers yet, or
its folder is outside `allowed_roots`. `srtl-stack-helper candidates` shows what
the helper finds.

**A stack shows as starting forever.** `srtl-stack-helper check` names the
container or check that fails: a health check, a mount, a URL.

**An ordered start stopped at a gate.** The log names what the gate waited for.
Fix it, then run `srtl-stack-helper up-all`. Running it again only starts what
is still down.
