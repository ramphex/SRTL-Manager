# Changelog

All notable changes are documented here. The project follows Semantic Versioning while allowing breaking changes in prerelease builds.

## [Unreleased]

## [0.1.7-beta.1] - 2026-12-26

### Fixed

- **Now Playing keeps the right local or remote label while a title is copied.** A stream that started from remote storage stays labelled remote until it ends, because the media server keeps reading the file it opened, also when you leave the page and come back later, or when Dupelix stops reporting the file after the copy. A stream started after the copy shows local right away.
- **Copy jobs ride out storage that stops answering for a while.** A file whose read fails or times out is no longer given up on after half a second. It is tried again after the rest of the job, up to two more times some minutes apart, and the job pauses for a minute when several files in a row cannot be read. A file that still cannot be read is listed as failed, with a note that part of it may be missing.
- **Healthy files with a Dolby TrueHD track are no longer rejected by media validation** with "ffmpeg reported more errors than could be recorded". Files that really are damaged now fail with the damage named instead of that message.
- **A complete video is no longer called truncated because its last subtitle stays on screen past the end.** A video that stops while its subtitles go on still fails.

## [0.1.6] - 2026-12-24

Everything from 0.1.6-beta.1 to 0.1.6-beta.8. The beta sections below have the full detail.

### Added

- **Dupelix in Now Playing.** Dupelix servers are added in **Settings > Media servers** next to Plex and Jellyfin, and their streams show live with Stop, local or remote, and the real send rate where the API key allows it.
- **A broken link review.** **Library > Broken links** lists library symlinks whose target is gone, deletes them safely and asks Radarr or Sonarr to rescan. Another list shows file records Radarr or Sonarr still has with nothing on disk.
- **Client locations from a GeoLite2 City database** that comes with SRTL and updates itself every week. There is nothing to set up. **Settings > About** has the license and credits.
- **Required mounts.** With `SRTL_REQUIRED_MOUNTS`, scans, copies and purges wait while a storage mount is down. See [Required mounts](docs/required-mounts.md).
- **Stack management (optional, off by default).** A Stacks page starts, stops and updates the Docker Compose stacks on the host through a small helper that one command installs, and can start them in order at boot. See [Stack management](docs/stack-management.md).
- **Invitations (optional, off by default).** Invite links let people join your Plex and Jellyfin servers and remove their access again when it runs out. See [Invitations](docs/invitations.md).
- **Safety checks for storage.** Copies check the free space first. Scans stop when a library or storage folder is suddenly empty, and purges wait for you when many links disappear at once.
- **Signed images.** Published images carry a build provenance statement that the GitHub CLI can verify.

### Changed

- **Delete remote source after copy now works for scanned links.** Before, the source was usually kept. The local copy and the library's other links are checked again right before the source is deleted.
- **Staying signed in.** A browser is signed out after 7 days without activity instead of 12 hours, and 30 days after sign-in instead of 14. Installs that set `SRTL_SESSION_IDLE_HOURS` or `SRTL_SESSION_MAX_AGE_DAYS` keep their own values.
- **Recent jobs** shows 25 rows at a time.
- `docker-compose.yml` runs Postgres with a read-only root filesystem and minimal privileges, rotates container logs, limits process counts, and offers optional memory limits.
- SRTL's app, data and web folders are refused as the backup location, and library folder names can no longer start with a dot.

### Fixed

- A copy no longer writes to the disk under an unmounted storage folder, and files on storage that is not mounted are no longer treated as deleted.
- Files that a link reaches by another path, such as a symlinked folder inside storage, are no longer listed or purged as orphans. Purges follow every library link again right before deleting.
- Opening and closing Now Playing quickly no longer uses up its connections.
- The dashboard no longer flickers with Now Playing in Safari.
- Invalid ids get a clear error instead of a server error, and failed jobs no longer show database queries.

### Security

- **A signed-in moderator could run some actions meant for admins** by dropping the connection while the server was busy. The web framework is updated to a version that fixes this (GHSA-xf8g-mcp2-r5vm). It could not be done without signing in.
- One person can no longer block sign-in, library search or Now Playing for everyone else, and repeated wrong passwords at a password prompt pause that prompt.
- Media tools run without SRTL's environment and can only open local files, outbound address checks cover more IPv6 forms, and inline styles are no longer allowed.
- The image has no setuid programs, picks up Debian's security fixes on every build day, and both platforms are scanned before publishing. Dependencies are updated.

### Upgrade notes

Upgrading from 0.1.5 applies database migrations 38 to 43 automatically. **Back up the database first**: migrations can't be undone by going back to an older image. No setting in `.env` needs to change.

- A library with more than 5,000 links needs one full symlink scan after the update before orphan purges and remote source deletes work.
- With Docker Compose, use the new `docker-compose.yml`. It adds a `/geoip` mount (`SRTL_GEOIP_HOST_PATH`, default `./geoip`, owned by `SRTL_UID`) so location updates survive restarts. The database folder stays the same.
- From an earlier 0.1.6 beta with stack management, update the helper to 2.1.0 and run `sudo srtl-stack-helper setup` once.

## [0.1.6-beta.8] - 2026-12-24

Fixes from a full security review: copies and purges are much more careful when storage goes missing, one person can no longer block Now Playing or library search for everyone, and the stack helper and invitations close several gaps. Database migrations 42 and 43 record where library links into storage really lead and which copies are deleting their source.

### Added

- **Free space check.** A copy to local storage is refused before it starts when the file would not fit.
- **Confirmation after a large drop in links.** A scan stops when a library folder that had links, or a storage folder that had files, is suddenly empty. Purges wait when most of a small library folder, a quarter of a larger one, or 1,000 or more links disappear at once. **Emptied on purpose** or **They are gone** lets them continue. Renaming titles in Radarr or Sonarr does not count as links disappearing.
- **Signed images.** Published images carry a build provenance statement that the GitHub CLI can verify. Both the amd64 and arm64 images are scanned, and the scanned image is exactly the one published.
- **Optional memory limits** in `docker-compose.yml`: `SRTL_API_MEMORY_LIMIT`, `SRTL_WORKER_MEMORY_LIMIT` and `SRTL_POSTGRES_MEMORY_LIMIT`.

### Changed

- **Delete remote source after copy now works for scanned links.** Before, the source was usually kept. The source is set aside, the local copy is opened and checked again, and the library on disk is checked for other links to it before it is deleted. That needs a complete symlink scan from the last 24 hours; otherwise the source is kept with a warning.
- Each person can have up to 20 audits waiting, and the same audit cannot be queued twice.
- A library search can have up to 40 words and 300 characters, and stops after 5 seconds. The work list search waits for a pause in typing and cancels searches you have moved past.
- SRTL's app, data and web folders are refused as the backup location.
- **Stack helper 2.1.0.** Compose runs only in folders and files that nobody but root can change. An update is refused when the running containers were started with other compose files or another project name. The worker gets its own secret, which can only read the status. The installer also works without a terminal on Debian and Ubuntu.
- The action audit records changes to settings, media servers, Radarr, Sonarr, watch sync and path migrations by field name, never by value.
- `docker-compose.yml` runs Postgres with a read-only root filesystem and minimal privileges, rotates container logs, and limits process counts.
- Library folder names can no longer start with a dot.
- The image is smaller and has no setuid programs. Dependencies and Debian packages are updated.

### Fixed

- A copy no longer writes to the disk under an unmounted storage folder.
- Files on storage that is not mounted are no longer treated as already deleted, so their links stay.
- Files that a link reaches by another path, such as a symlinked folder inside storage, are no longer listed or purged as orphans.
- A title rescan no longer marks links missing when the rest of its library folder is gone too.
- Purges and source deletes follow every library link again right before deleting, so a storage folder that was moved or replaced by a symlink since the last scan keeps its files. Nothing is deleted while SRTL cannot tell where a link leads, for example because storage does not answer. A file last used by a link that is broken now stays until that link is removed, changed or works again.
- A file swapped in while a copy, purge or delete is running is recognised on Linux, which reuses file numbers.
- Storage that does not answer no longer holds up new jobs.
- Broken links are not deleted while the storage they point to may be unmounted.
- Opening and closing Now Playing quickly no longer uses up its connections. Each account has its own limit, and some places are kept for admins.
- A mistyped health check address on one stack no longer breaks the Stacks page, the status or the start order.
- A join that fails part way is cleaned up, or listed as **Join failed** until it is.
- The ordered start at boot can be turned on with current Docker versions.
- Moderators copy invite links with the correct address.
- Invalid ids get a clear error instead of a server error, and failed jobs no longer show database queries.

### Security

- Disabling or deleting an account ends the invite links it made, and people whose access was removed or ran out cannot return through the same link.
- Repeated wrong passwords at a password prompt pause that prompt for a short time. You stay signed in.
- One client cannot hold every sign-in slot, and a busy sign-in waits briefly instead of failing.
- Webhooks refused for a wrong secret appear in Security activity.
- Outbound address checks cover IPv6 forms that contain an IPv4 address, and inline styles are no longer allowed.
- Media tools run without SRTL's environment and can only open local files.
- The development server no longer serves the data folder, backups or other private files.

### Upgrade notes

Migrations 42 and 43 run by themselves, and no setting needs to change. A library with more than 5,000 links needs one full symlink scan after the update before orphan purges and remote source deletes work again. To use the new `docker-compose.yml`, replace the old file and run `docker compose up -d`; the data folder stays the same.

With stack management, update the helper to 2.1.0, then run `sudo srtl-stack-helper setup` once to give the worker its own secret. Everything keeps working until then. After that, file work pauses if the worker's secret is wrong or missing. Compose folders, their parents and their files must be writable by root only. See [Stack management](docs/stack-management.md).

## [0.1.6-beta.7] - 2026-12-18

SRTL can optionally hand out invite links that let people join your Plex and Jellyfin servers, and removes their access again when it runs out. Stacks are now managed from Settings, and the stack helper installs, updates and uninstalls with one command each. Database migration 41 adds the invitation tables.

### Added

- **Invitations (optional, off by default).** An Invites page creates links that let people join your Plex and Jellyfin servers. Each link has an expiry, a use limit, the servers and libraries it grants, and optionally how many days the access lasts. The public `/join/<code>` page works on a phone. On Jellyfin the person picks a username and password and gets an account that sees only the invited libraries. On Plex they sign in with their own Plex account and the invited libraries are shared with it. If any step fails, what was already done is undone. Afterwards they see a Get started page whose text you edit (headings, lists and links, never HTML). The page lists everyone who joined, with **Remove access**, which disables the Jellyfin account and unshares the Plex server. When access runs out, a worker job does the same, and tries again later if a server is offline. Someone who joins both servers gets a watch sync pair, waiting for your preview and approval. The join routes take no session, have their own request limits, slow down an address that tries wrong codes, compare codes in constant time and keep them out of the logs. Turn it on with `SRTL_INVITES=true` and give the join page its own hostname with `SRTL_JOIN_ORIGIN`. See [Invitations](docs/invitations.md).

### Changed

- **Stacks are managed in Settings.** Owners and admins add, remove, reorder and edit the stacks under Settings > Stacks: the label, the project or unit, whether it runs SRTL, is a gate, is one SRTL depends on, or is stopped by Stop all, when it counts as up, a URL check and mount checks. Saving asks for the password again and is recorded in the action audit. SRTL can only pick what `srtl-stack-helper` finds on the host: Compose projects Docker knows (optionally only inside `allowed_roots`) and systemd mount units, plus units listed in `extra_units`, so it still never sends a folder, a unit name or a command of its own. The helper keeps the list itself, so the boot order works without SRTL. The Stacks page stays the place to start, stop, update and read logs. See [Stack management](docs/stack-management.md#the-stack-list).
- **One command installs the stack helper.** Each release carries `install-stack-helper.sh`, run as `curl -fsSL <release address> | sudo sh`. It downloads the helper of the same release, checks it against the release's `SHA256SUMS`, installs it with its config, secret and service, and connects SRTL through a separate `docker-compose.stacks.yml` and three lines in `.env`, with no hand-edited YAML. It backs up what it changes, and running it again changes only what differs. `srtl-stack-helper self-update` and an **Update helper** button in SRTL (password and audit entry) fetch the helper of SRTL's own release; SRTL sends only its version. `srtl-stack-helper boot enable|disable` sets up the ordered start at boot, including Docker's drop-in, and `srtl-stack-helper uninstall` undoes all of it. See [Install](docs/stack-management.md#install).
- **Dependency updates.** Libraries and the pinned workflow actions are updated, which clears the open security advisories.

### Upgrade notes

Upgrading from 0.1.6-beta.6 applies database migration 41 automatically. It adds the tables for invite links and the people who joined through them, and the job that removes expired access; nothing existing changes. **Back up the database first**: migrations can't be undone by going back to an older image, so going back to 0.1.6-beta.6 means restoring that backup. Invitations stay off unless `SRTL_INVITES=true` is set.

- **Stack helper 2.0.0.** Settings > Stacks needs the helper of the same release. A helper from before 2.0.0 is updated by running the release's installer again; the Stacks page and Settings > Stacks show the line. From 2.0.0 on, the helper updates itself from the Update helper button or `srtl-stack-helper self-update`. Everything else keeps working with an old helper. On its first start, helper 2 copies the `[[stack]]` tables in `config.toml` into its own stack list once and ignores them after that. The installer adds `docker-compose.stacks.yml` and `COMPOSE_FILE` to SRTL's folder; an install that already mounts the socket in `docker-compose.override.yml` keeps working, since Compose merges the same mount once.

## [0.1.6-beta.6] - 2026-12-14

SRTL can optionally manage the Docker stacks on its host from a new Stacks page, and pauses file work while a stack or a required mount it depends on is down. Browsers stay signed in longer by default. Both new features are off until set up. There is no database migration.

### Added

- **Stack management (optional, off by default).** A Stacks page for owners and admins shows each Docker Compose stack on the host. It lists the containers, whether they run and are healthy, their image, and whether a newer image is out. It can start, stop, restart or update a stack, with live progress and health after an update. It can also start or stop the whole set in order, and set whether the stacks start at boot, or hold only the next boot. Every action asks for the password again. The page warns about running copies and active streams first. The work is done by `srtl-stack-helper`, a small root helper on the host that SRTL reaches over a Unix socket with a shared secret. SRTL never gets the Docker socket, and the helper acts only on the stacks in its own config. The helper also starts the stacks in order at boot (SRTL and its database first, then the mounts, then everything else together) and has a command line with the same actions. The page also shows each stack's recent logs, with a container picker, a refresh button and an optional auto-refresh, and CPU and memory per container and per stack, with the host's memory and swap at the top. Reading logs and figures needs no password. Turn it on with `SRTL_STACKS=true`. All routes sit under `/api/stacks`, so a reverse proxy can block them. See [Stack management](docs/stack-management.md).
- **File work pauses while storage is down.** With stack management on, scans, audits, copies, purges and restores wait while a stack SRTL depends on is down, or is being stopped, restarted or updated. Jobs already running are requeued, not failed, and resume by themselves once the stack is back. Watch sync and database backups go on.
- **Required mounts.** `SRTL_REQUIRED_MOUNTS` lists the mounts SRTL's file work needs, each optionally with a folder under it that must not be empty. A mount counts as up only when it is a real mount point, its folder has something in it, and the check answers within 10 seconds. Each check runs in its own short-lived process, so a hung NFS or FUSE mount cannot block SRTL. While one is down, scans, audits, copies and purges wait as above, with or without stack management, and a scan checks again right before it writes its results. SRTL also checks its storage paths only once the mounts are up, so it can start before them instead of waiting in a shell loop. The dashboard has a Storage line, and the Stacks page shows each mount next to its stack. See [Required mounts](docs/required-mounts.md).

### Changed

- **Staying signed in.** A browser is now signed out after 7 days without activity instead of 12 hours, and 30 days after sign-in instead of 14. Installs that set `SRTL_SESSION_IDLE_HOURS` or `SRTL_SESSION_MAX_AGE_DAYS` keep their own values.
- **Recent jobs shows 25 rows at a time.** A folded run of repeated jobs counts as one row.
- **Now Playing player names.** A card leaves the player's name off when it only repeats the app, such as an Apple TV app on an Apple TV; the hover still shows the device and platform.
- **Dupelix client builds.** When a Dupelix app sends its build number, Now Playing shows it after the version.

### Upgrade notes

Upgrading from 0.1.6-beta.5 is an image change only: there is no database migration and no settings in `.env` need to change. Stack management stays off unless `SRTL_STACKS=true` is set and the host helper is installed, and required mounts are checked only when `SRTL_REQUIRED_MOUNTS` is set. Installs whose `api` and `worker` wait for their mounts in a shell loop keep working; `SRTL_REQUIRED_MOUNTS` can replace that wait, see [Required mounts](docs/required-mounts.md).

## [0.1.6-beta.5] - 2026-12-02

Now Playing places clients by city far more accurately, using a GeoLite2 City database that comes with SRTL and updates itself weekly. No account or setup is needed. There is no database migration; Docker Compose installs should add the new `/geoip` mount.

### Added

- **Client locations from a GeoLite2 City database that comes with SRTL.** Now Playing places public client addresses with MaxMind's free GeoLite2 City database instead of plex.tv, which often names a provider's data center instead of the client's city. There is nothing to set up and no MaxMind account to create: the image carries a compressed copy of the current edition, and SRTL looks for a newer one on its GitHub release `geolite2` once a week, checks it against the release's checksum, and keeps it in the new `/geoip` folder. Lookups stay on the SRTL server; plex.tv is asked only for addresses the database has no city for. As MaxMind's license asks, a copy built more than 35 days ago is never used, so an install that cannot reach GitHub falls back to plex.tv until SRTL is updated. See [Now Playing](docs/now-playing.md#geolite2-city-database).
- **Settings > About.** The license, a link to the source, and the credit for the GeoLite2 data.

### Upgrade notes

There is no database migration. Docker Compose installs should add the new `/geoip` mount to the API service from `docker-compose.yml`, with a host folder owned by `SRTL_UID` (`SRTL_GEOIP_HOST_PATH`, default `./geoip`), so weekly updates survive restarts. Without it SRTL still uses the bundled copy and downloads updates again after each restart.

## [0.1.6-beta.4] - 2026-12-01

Dupelix streams in Now Playing can show whether the file plays from local or remote storage, and their bandwidth is now what Dupelix actually sends instead of a burst figure. Dependency updates and refreshed image packages clear the open security advisories. There is no database migration.

### Added

- **Local or remote on Dupelix streams.** Now Playing labels a Dupelix stream local or remote when the API key has the Dupelix permission **See the file each stream plays** (`activity.paths`, Dupelix API revision 157), which only an administrator's key can carry. SRTL maps the path Dupelix plays through the server's path prefix mappings to its links, the same way as for Plex and Jellyfin. Without the permission, or when Dupelix does not know the path, the card shows no label, as before.

### Changed

- **Dupelix bandwidth is the real send rate.** A Dupelix stream's bandwidth is now the rate Dupelix actually sent to the player over about the last 20 seconds (`sendRateKbps`, Dupelix API revision 167), counted in the total like Plex's figure. It reads 0 while the player is buffered ahead and paused streams are still left out of the total. An older Dupelix shows an estimate from the bitrate. SRTL no longer reads Dupelix's burst throughput figure, which ran far above what a stream actually used.

### Security

- **Dependency fixes.** The file matching library used by the static file server moves to a release that fixes a slow pattern match (CVE-2026-137196), and a build tool used only during development is updated to clear an audit finding. SRTL only matches its own fixed patterns, so neither was reachable from outside.
- **Base image packages refreshed every build day.** The image's Debian package upgrade step now reruns at least once a day instead of being reused from an earlier build, so the image ships the fixed zlib (CVE-2026-85091) and zstd (CVE-2026-124851), and future fixes arrive with the next build.

### Maintenance

- **Dependency updates.** Minor updates to the data fetching library, the icon library and the lint rules. No behaviour changes.

### Upgrade notes

Upgrading from 0.1.6-beta.3 is an image change only: there is no database migration and no settings in `.env` need to change. To get the local or remote label on Dupelix streams, add **See the file each stream plays** to the Dupelix API key SRTL uses; the key must belong to a Dupelix administrator.

## [0.1.6-beta.3] - 2026-11-26

Dupelix streams in Now Playing now arrive live over Dupelix's activity stream, with polling as the fallback. The container image picks up Debian's latest security fixes, and the automated checks run faster. There is no database migration.

### Changed

- **Dupelix is Live in Now Playing.** SRTL follows each Dupelix server's activity stream, so plays, pauses and stops show within about a second and the server line reads **Live**, the same as Plex and Jellyfin. While the stream is down SRTL polls every 5 seconds, reads **Polling**, and reconnects after the delay Dupelix asks for, picking up from the last change it saw. A stream that goes quiet for 45 seconds is treated as dead, and one that ends before sending anything counts as a failed connection, so SRTL backs off instead of reconnecting in a loop. A Dupelix older than API revision 152 has no stream and is polled as before. When Dupelix refuses the key on the stream, SRTL stops retrying and shows the same message as a refused poll. SRTL keeps one stream per server and always closes the old one before opening a new one, including when Now Playing shuts down.

### Security

- **Base image packages upgraded.** The runtime image installs Debian's latest package updates while it is built, so it ships the fixed libpam (CVE-2025-6020) and future fixes arrive between base image refreshes.

### Maintenance

- **Faster checks.** The automated checks run as parallel jobs (type checks, lint and audit; three unit test shards; browser tests; the container build and scan), and the unit tests set up their databases and test accounts faster. The WebKit Now Playing test follows its links from the keyboard, so it no longer depends on the browser painting frames. No behaviour changes.

### Upgrade notes

Upgrading from 0.1.6-beta.2 is an image change only: there is no database migration and no settings in `.env` need to change.

## [0.1.6-beta.2] - 2026-11-26

Dupelix servers can be connected in **Settings > Media servers**, and their streams appear in Now Playing next to Plex and Jellyfin, with Stop where the API key allows it. Media servers are added from one **Add server** menu. Database migrations 39 and 40 add the new server type.

### Added

- **Dupelix in Now Playing.** **Settings > Media servers** has one **Add server** button that opens a menu of Plex, Jellyfin and Dupelix; Dupelix takes the server's address and a Dupelix API key. Create the key in Dupelix under **Admin > Integrations**; SRTL names its permissions the way Dupelix's key form does. The key needs **See who is watching**; **Stop playback streams**, **See playback client IP addresses** and **Let API keys created by this role include guests' streams** add Stop, client addresses with LAN or WAN, and guest profiles, and **Browse the library** lets SRTL look up artwork for a stream that carries none. **Test connection** records the Dupelix version and API revision, and fails with one short status message when the key has expired, lacks a required permission, or is LAN only on an HTTPS address. A Dupelix server's card shows the same details as Plex and Jellyfin servers; nothing about the key itself is shown or kept, and optional permissions the key lacks just hide their features. Now Playing polls each Dupelix server every 5 seconds while the page is open, which is its normal state because Dupelix has no push channel yet. It reads 100 streams per page and, when Dupelix asks it to slow down, waits as long as Dupelix says while keeping the last streams on screen. Cards show the user and profile (and the device's signed-in account when someone else is watching), the device and app, the title with its show, season and episode, the position, pause and buffering, the play method and each track's decision, source and output media, whether the encoder and decoder run on the GPU, HDR tone mapping, the encoder speed, the throughput, and why Dupelix chose that route. Posters come from the signed artwork links each stream carries, fetched through SRTL without the key and cached by link; links on Dupelix's public HTTPS address are followed when SRTL uses a local route, and nothing but the signed artwork path is fetched. SRTL can reach Dupelix on its local integration routes: it sends the key on every request, and the connection test tells a wrong address (HTTP 404) from an invalid or revoked key (HTTP 401). **Stop** sends the message as plain text and ends playback when Dupelix says the stream can be stopped and the key has **Stop playback streams**, then checks that the stream is gone. Details an older Dupelix server does not report are left out instead of guessed. Dupelix does not report file paths, so its cards show no storage source. Watch sync does not use Dupelix servers yet.

### Fixed

- **Server icons line up with names.** On Now Playing cards the server icon sits centred on the user's name, and the Plex, Jellyfin and Dupelix marks are sized to match the other icons.

### Maintenance

- **Dependency updates.** Patch and minor updates to the rate limiter, the API docs page, the data fetching library, the icon library, the HTTP client and the test runner, and to the code scanning and dependency review actions. No behaviour changes.

### Upgrade notes

Upgrading from 0.1.6-beta.1 applies database migrations 39 and 40 automatically. Migration 39 adds Dupelix to the allowed media server types, and migration 40 removes a column only a pre-release build used; existing Plex and Jellyfin servers are unchanged. **Back up the database first**: migrations can't be undone by going back to an older image. No settings in `.env` need to change.

## [0.1.6-beta.1] - 2026-11-25

A new **Library > Broken links** review lists library symlinks whose target is gone and deletes them safely, then asks Radarr or Sonarr to rescan, and a second list shows file records Sonarr or Radarr still has with nothing on disk. The dashboard no longer flickers with Now Playing in Safari. Database migration 38 adds the review's tables.

### Added

- **A broken link review.** **Library > Broken links** lists library symlinks whose target is gone, grouped by folder and title, with the link, its target and when a scan first found it broken, and the dashboard's broken link count opens it. Delete the selected links or all shown as a job. Only the symlinks are removed, never a file on storage, and each link is checked again right before it goes: still a symlink, still pointing at the same target, the target still gone and its storage still mounted. A link that changed is skipped and listed in the result. After the delete, Radarr or Sonarr is asked to rescan each affected title, since Sonarr stops a whole series rescan at the first broken link and so never marks the episode missing. An option, off by default, also searches for the removed items. The **Removed** tab can ask for the rescan again later. Deleting is blocked while a storage location looks down or empty, or when the broken count jumped far above the previous full scan, until a full symlink scan with the mount up confirms it. Links whose target exists but cannot be read are not listed. It takes the same permission as the orphan review.
- **Sonarr and Radarr records with nothing on disk.** A third tab on **Library > Broken links** lists file records Sonarr or Radarr still has where the library has nothing at all, grouped by title with the recorded path and episode. Sonarr only looks at the disk when a series is rescanned, so it keeps such episodes as present. The check runs after every full symlink scan and from **Check now**. It reads the library inventory first and the disk only where the inventory has no link, asks Sonarr one series at a time, and reports an instance it can't reach without failing the rest. Nothing is deleted from this list: choose records to ask for a rescan, and optionally a search. It is skipped, and the list hidden, while storage looks down.

### Fixed

- **The dashboard no longer flickers with Now Playing in Safari.** After leaving Now Playing, Safari could keep flashing old frames of that page over the dashboard until the dashboard's Now Playing card connected. Now Playing no longer repaints the whole page on every frame or blurs the content under its header, and the page and the dashboard card share one live connection, so moving between them shows the current streams at once instead of reconnecting.

### Maintenance

- **Dependency updates.** Minor updates to the icon library and the TypeScript lint tooling. The lint update clears a moderate advisory in a file pattern matching dependency, so `npm audit` reports no known vulnerabilities. No behaviour changes.

### Upgrade notes

Upgrading from 0.1.5 applies database migration 38 automatically. **Back up the database first**: migrations can't be undone by going back to an older image. No settings in `.env` need to change.

## [0.1.5] - 2026-11-20

Everything from 0.1.5-beta.1 to 0.1.5-beta.10. The beta sections below have the full detail.

### Added

- **A file header check.** At the end of each scan, new and changed video files linked from the library are checked to start with a known video container, and a slow background pass checks the rest. Files that are empty, tiny, all zeros, an archive that was never unpacked, or not a video at all are listed on **Library > Damaged files** as **Bad header**, with the reason in plain words. Such a file is never copied to local storage, and nothing is deleted automatically. **Settings > Advanced > Check file headers after scans** turns it off.
- **Ask Radarr or Sonarr to rescan** after a delete. Removing failed-copy symlinks and deleting from **Library > Damaged files** can ask the instance that manages each title for one rescan per movie or series, so it shows the title as missing.
- **Audit estimates and a nightly local audit.** The audit window shows how many files an audit covers, their size and a rough time before it starts. An optional nightly fast audit of local files (off by default) runs in a chosen window and picks up where it stopped. Files that failed their last audit are listed on **Library > Damaged files**, where they can be audited again. See [Audits](docs/audits.md).
- **Purge orphans modified in the last 24 hours** with a switch in the orphan review, off each time the page opens. Files in an unfinished copy or still used by a symlink stay protected.
- **Purge checks.** Every delete is confirmed straight after, remote deletes are checked again after a short wait, and files that come back are listed as such, shown in the review again and never counted as deleted.
- **Recent jobs paging and search**, ten jobs at a time, searching every job by id, type, status, folder or title.

### Changed

- **Storage policies are set per library folder.** The same title can be kept local in one folder and remote in another, for example a 1080p copy and a 4K copy. Existing assignments carry over unchanged, and Radarr and Sonarr tags follow the folder each instance maps.
- **Targeted audits.** Audits no longer byte-compare against the copy source by default (copies already do), and library-wide remote and deep audits are refused with the reason. Audits of a title, folder, path or selection work as before.
- **The Dashboard is a summary** of everything SRTL runs, with problems first and quick buttons for a scan, an audit, watch sync and a backup. The previous Dashboard is now **Library > Overview**.
- **Now Playing** cards fold to one line with the play method, bandwidth and quality, can be filtered by server, show a shorter location, and have a progress bar with what the server has ready and the time left.
- **Adding a Plex server leads with Sign in with Plex**, with pasting a token kept as a manual option.
- **Orphan purges no longer offer a re-request**, since an orphan has no library link and a new copy could only be a duplicate. Damaged files keeps the option.
- Remote storage scans no longer count files the remote mount lists but cannot open.
- Dependencies are updated, and the container build no longer downloads the PostgreSQL signing key.

### Fixed

- **Restore** in the orphan holding area and **Discard partial copy** work in the standard Docker setup.
- The API and worker keep running when the database closes an idle connection.
- Sonarr upgrade imports are accepted by the webhook, and rejected Radarr and Sonarr notifications are logged.
- No false error after a successful Plex sign-in.

### Security

- Sign-in lockouts are tied to the username and the client together, attempts are counted before the password is checked, and at most two password checks run at once.
- The orphan holding area and every purge check each file and folder by its real path right before moving or deleting it.
- Release builds verify the code in a job with a read-only token, separate from the job that publishes images, and images are scanned before their version tag is pushed.

### Upgrade notes

Upgrading from 0.1.4 applies database migrations 31 to 37 automatically. **Back up the database first**: migrations can't be undone by going back to an older image. No settings in `.env` need to change. Migration 33 copies each title's storage policy to every folder that holds it, and migration 34 turns a saved byte-compare default of **on** into **off**.

## [0.1.5-beta.10] - 2026-11-20

Dependency updates only. There is no database migration.

### Maintenance

- **Dependency updates.** Patch and minor updates to the Fastify CORS, static file and API documentation plugins, the icon library, the build tool and its React plugin, the linter, the browser test runner and the test DOM library. No behaviour changes.

## [0.1.5-beta.9] - 2026-11-20

The Dashboard is now a short summary of everything SRTL runs, with the previous Dashboard moved to Library > Overview. Orphan review can include files modified in the last 24 hours, orphan purges no longer offer a re-request, and Now Playing shows a shorter location and a progress bar with what the server has ready and the time left. There is no database migration.

### Added

- **Purge orphans modified in the last 24 hours.** The orphan review on both storage locations has a new **Include files modified in the last 24 hours** switch. Files and folders changed in the last day are still hidden by default, because an import or download may be using them. With the switch on, those whose only protection is the 24-hour rule are listed with a marker such as "Modified 3h ago", count in the label and filter totals, and can be selected, purged with **Purge selected** or **Purge all eligible**, held or deleted. The confirmation says how many recent items are included. Files that are part of an unfinished copy or that a symlink still uses stay protected and unlisted, and every file is still checked right before it is touched: a recent file must be unchanged since the last scan, and a recent folder must hold nothing newer than the scan saw. The switch is off each time the page opens. `POST /api/orphans/purge` takes an optional `includeRecent` (default false), which is recorded in the job options and the action audit, and each orphan and folder in `GET /api/orphans` now has a `protectedKind` (`copy`, `link` or `recent`) next to `protectedReason`. The Damaged files page is unchanged.

### Changed

- **Now Playing shows a shorter location.** A client in the United States reads "City, State" and every other client reads "City, Country", instead of city, region and country together. Missing parts are left out, so a client with no known city shows the state and country, or just the country.
- **Now Playing's progress bar shows what the server has ready, and time left.** A lighter part of the bar shows how far ahead the server has prepared a transcode or direct stream, from Plex's transcoder position or Jellyfin's transcode completion; hovering the bar says how far ahead that is. Direct play has nothing to prepare, so it has no lighter part. The right side shows the time left instead of the total length, and its tooltip gives the total and the local time playback will end. The bar's full length shows in a very light shade, what is ready in a medium one, and what has played in full color. The server icon on a card no longer shows a second, browser-made tooltip, and tooltips across SRTL no longer turn the pointer into a question mark.
- **Orphan purges no longer offer a re-request.** An orphan has no library link, so its title is either linked to another file or already shown as missing in Radarr or Sonarr, and asking for a new copy could only bring in a duplicate. The option is gone from the selection bar and from Purge all. Damaged files keeps it, since deleting a damaged file removes a linked copy.
- **The Dashboard is a summary of everything SRTL runs.** A **Status** list gives one line per area: jobs, Radarr and Sonarr, re-requests, media servers, watch sync, backups, accounts, security and system health. Problems come first, and colour marks problems only. On a phone it shows only what needs attention, then one "All clear" line naming the rest. Small buttons in the header run **Scan library** and **Run audit** with the saved scope (the button next to each opens the scope picker), **Sync watch state** and **Back up now**. Below are up to three Now Playing streams, running jobs with a thin progress bar and a stop button, failed jobs from the last 24 hours with Retry, and one line of Library counts that open the matching Library views. Each line and button only shows for roles that can use it.
- **The previous Dashboard is now the Library overview.** Needs attention, Storage overview, the damaged files line, Quick actions with their scope pickers, Library Summary with its per-title lists, and Recent jobs moved to **Library > Overview** with the same look. The Overview's entry cards are gone, since every count on them is in Needs attention, Storage overview or the damaged files line; the symlink and file counts in Storage overview now open their views, as the cards did, and the view tabs above are unchanged.

### Maintenance

- **The container build no longer downloads the PostgreSQL signing key.** The PostgreSQL project's public apt signing key is now stored in the repository (`docker/apt.postgresql.org.asc`) and copied into the image, so a slow or unreachable postgresql.org can no longer fail the build. The build still checks the file against its pinned sha256.

## [0.1.5-beta.8] - 2026-11-17

Recent jobs on the Dashboard shows ten at a time with Show more and a search, Now Playing cards fold to one line and can be filtered by server, and adding a Plex server leads with Sign in with Plex. There is no database migration.

### Changed

- **Recent jobs shows ten at a time, with a search.** The Dashboard list starts with the newest ten jobs (running and queued jobs first, as before) and **Show more** under the list loads ten more each time. The magnifying glass in the list header opens a search box that looks through every job, not only the loaded ones or the **Finished within** window: by id (`#123` for one job), type, status, and the folders and titles a job covers. Results page ten at a time the same way, a search that matches nothing says so, and Escape or the X closes the search and clears it. Running jobs and status changes keep updating in place. The list reads from the new `GET /api/jobs/page` endpoint (`offset`, `limit` up to 50, `q`, `completedWithinMinutes`), which says whether more jobs exist; `GET /api/jobs` is unchanged.

- **Now Playing cards are folded.** Each stream's play method, formats, transcoder, reasons and bandwidth fold into one line, such as "Transcode (HW) 10.5 Mbps · 4K → 1080p": the bandwidth and the quality (4K, 1440p, 1080p, 720p or SD), with an arrow when a transcode changes the resolution. The chevron next to it shows the full details; each card remembers its choice for the browser session and starts folded. A new bottom row shows the user, the server and the location (LAN or WAN, plus the plex.tv location when known). The client IP is no longer printed on the card: hover, focus or tap the location to see it. **Stop** is now a small red X, labelled "Terminate the stream", and opens the same confirmation and message as before.

- **Choose which servers Now Playing shows.** Each server in the server line is now an on/off toggle, and all are on by default. Turning one off hides its streams and leaves them out of the pills; host CPU, memory, network and GPU are never filtered. The choice is saved with your account, a server added later starts on, and with every server off the page says "No servers selected". A small Plex or Jellyfin icon next to each server name, in the server line and on each card, shows the server type.

- **Adding a Plex server leads with Sign in with Plex.** The add form explains that signing in connects automatically, and **Add and sign in with Plex** adds the server and opens the plex.tv window right away. Pasting a token moved under **Or enter a token manually**, with where to find your own account token and the warning never to use the server's `PlexOnlineToken`. On a connected server, **Sign in with Plex again** now says that it reconnects the server.

### Fixed

- **No false error after signing in with Plex.** A check that arrived while the sign-in was still being saved could show "This Plex sign-in is no longer pending" next to a successful connection. Checks no longer overlap, they stop once the sign-in is approved, and a late check for the sign-in that just finished reads as signed in. A sign-in that really expired or was replaced by a newer one still says so and asks you to start it again.

## [0.1.5-beta.7] - 2026-11-16

The file header check only reads files linked from the library, names archives that were never unpacked, and shows why each Bad header file failed. Database migration 37 queues earlier "not a video" failures for a new check.

### Added

- **Archives are named.** A video file that starts with a RAR, 7z or ZIP header now fails the header check as **Archive, not a video: the download was never unpacked**, instead of "not a video". Database migration 37 queues linked files that already failed as "not a video" for the end of the next scan, so those that are archives get the new reason; they stay listed with their old result until then.

### Changed

- **Damaged files says why a header failed.** Bad header rows show the reason in plain words under the status ("Too small to be a video", "Starts with zeros: no video data", "Not a video file: the start of the file isn't any known video format", or the archive reason), and the **Stored** column shows a dash for them instead of a misleading 100%. The Damaged files API returns the same text as `headerFailReason`.

- **The file header check only reads files linked from the library.** A storage file that no library symlink links to is an orphan and is left to **Orphan review**: neither the end of a scan nor the background pass reads it, so orphaned remote copies that cannot be read no longer sit waiting on a retry. A file that loses its last link leaves the queue and any retry; a file that gains a link, new or relinked, is queued like a new file unless it already has a result for its current contents. **Library > Damaged files** lists **Bad header** only for linked files, and the checkmark only shows on linked files; results recorded for files that are now orphans are kept but hidden. Orphan review no longer shows header results.

## [0.1.5-beta.6] - 2026-11-15

Scans now check that new and changed video files start with a valid container, and a slow background pass checks the rest of the library. Database migration 36 adds the check result to each storage file.

### Added

- **File header check.** At the end of each scan, SRTL reads the first 64 KB of new and changed video files and checks that they start with a known video container. Files that are empty, under about 1 MB, all zeros, or start with something that is not a video are listed on **Library > Damaged files** as **Bad header**, on local or remote storage, where they can be deleted and re-requested; nothing is deleted automatically. Up to 200 files or 60 seconds are checked per scan and the rest at the end of the next one. Files already in the library are checked by a slow background pass that pauses during scans. A file whose check failed is not copied to local storage, and one never checked is checked when its copy starts. Files that passed show a small checkmark in file and link listings, Damaged files and copy progress. **Settings > Advanced > Check file headers after scans** turns it off; it is on by default. Database migration 36 adds the check result to each storage file.

## [0.1.5-beta.5] - 2026-11-13

Sonarr upgrade imports are now accepted by the webhook, and rejected Radarr and Sonarr notifications are logged. There is no database migration.

### Fixed

- Sonarr upgrade imports were rejected by the webhook (HTTP 400) and the new file was not picked up until a later scan. Sonarr lists the replaced files in `deletedFiles` on an upgrade, which SRTL expected to be a yes/no value. Upgrades and imports that carry several episode files now queue the usual series rescan, which also marks the replaced file's link as missing. Unknown fields in Radarr and Sonarr notifications are ignored, and a rejected notification is now logged as a warning with the fields that failed.

## [0.1.5-beta.4] - 2026-11-12

Deletes can ask Radarr or Sonarr to rescan the affected titles, the API and worker keep running when the database drops an idle connection, and dependencies are updated. Database migration 35 adds an action column to re-requests.

### Added

- **Ask Radarr/Sonarr to rescan** when removing failed-copy symlinks from a copy job's status window and when deleting from **Library > Damaged files**. Off until ticked for that delete. Once the symlinks are gone, the instance that manages each title gets one disk rescan per movie (`RescanMovie`) or series (`RescanSeries`), however many of its symlinks went, so it shows the title as missing. Rescans share the re-request pacing for each instance. The job reports how many were asked and which titles were not matched or not sent, with the reason; a paused instance never fails the delete, and its rescans can be retried once it is resumed. A title that also gets a re-request is not rescanned, since the re-request already removes the deleted file's record. The option notes that Sonarr's "Unmonitor deleted episodes" and Radarr's "Unmonitor deleted movies" can unmonitor rescanned titles, and that a re-request keeps them monitored. Database migration 35 adds an action column to re-requests.

### Changed

- Updated Fastify, undici, React Query, Vite, Vitest, jsdom, Playwright and other dependencies, and the pinned registry login and CodeQL actions.

### Fixed

- The API and worker no longer stop when the database closes an idle connection, for example during a database restart. The connection is replaced on the next query and a warning is logged. Closing the database now waits until every connection has disconnected.

## [0.1.5-beta.3] - 2026-11-11

Storage policies are set per library folder, and audits are targeted: byte compare is off by default, library-wide remote and deep audits are refused, and an optional nightly local audit is added (off by default). Database migration 33 copies each title policy to every folder that holds the title, and migration 34 adds audit columns.

### Changed

- Storage policies are now set per library folder instead of per title. The same title can be Location 1 in one folder and Location 2 in another, for example a 1080p copy kept local and a 4K copy left remote. Assigning, unassigning, copying, folder defaults, onboarding, and Radarr and Sonarr tags all work per folder, and assigning in one folder never changes another. Existing assignments carry over unchanged: database migration 33 copies each title's policy to every folder that holds the title. A saved policy for a title that is in no folder yet is placed in the folders where the title first appears.
- **Storage Policies** lists one row per folder copy, with a Folder column, the policy the title has in its other folders, and which folders a bulk change affects. Changing every folder that holds a title is an explicit choice.
- When two folders link the same file but want it in different places, the file stays where it is while any folder still uses it. A copy repoints only its own folder's links, its source is kept, and a replaced local file another folder still links is kept with a warning in the job log. The Storage Policies row shows which folders share files.
- Radarr and Sonarr tag each movie or series from the policy of the folder the instance maps, so a 4K instance and a 1080p instance can carry different tags for the same title. Importing tags and the default policy's Radarr review work per folder too.
- Audits no longer byte-compare against the recorded copy source by default. Copies already byte-compare every file, and the source is usually on the remote mount, so byte compare downloaded it again. The audit window has a checkbox to turn it on for one run, and the setting under **Settings > Advanced > Audit defaults** picks where it starts. Database migration 34 turns a saved **on** into **off**, since earlier versions saved it whenever any advanced setting was saved; a saved **off** is kept. Copy verification is unchanged.
- Library-wide remote audits and library-wide deep audits are refused, in the app and the API, with the reason. A remote audit reads every remote byte through the remote mount, and a deep audit of everything would keep the CPU busy for weeks. Remote and deep audits of a title, a folder, a path or a selection work as before. **Dashboard > Audits** now covers local folders only and says why.

### Added

- Before an audit starts, the audit window shows how many files it covers, their size, and a rough time for a fast and a deep audit, and how much a remote audit would read through the remote mount.
- **Audit local files every night** under **Settings > Advanced > Audit defaults**, off by default: a fast audit of local files without byte compare, in a window that starts at a chosen hour (01:00) and lasts a chosen number of hours (4). Never-audited files go first, then the oldest checked. It stops at the end of the window and continues the next night, and gives way to audits and scans someone starts. A line under the setting shows how much of the local library was checked in the last 30 days and how many nights a full pass takes. Database migration 34 records the last audit time and result on each file.
- Files that failed their last audit, manual or nightly, are listed on **Library > Damaged files** until an audit passes or the file changes, with the last audit's mode, result and time. **Audit** on a row and **Audit selected** start a fast or deep audit of just those files, including files no symlink points at. Audit findings link to the page.
- [Audits](docs/audits.md) describes audit modes, byte compare, what is refused and why, and the nightly audit.

## [0.1.5-beta.2] - 2026-11-10

Purges check that every delete happened, and remote scans no longer count files a remote mount lists but cannot open. Database migration 32 adds two columns to purge items.

### Fixed

- A purge no longer reports a file as deleted when storage still shows it. Each delete is checked straight after, and a file that a lookup still finds and that still opens fails with that reason. A file storage still lists but cannot open counts as deleted, with a note.
- When another copy appears at a deleted remote path, the purge checks it like any orphan (except for matching the inventoried size and date) and deletes it too, up to 3 deletes in all. A path that keeps getting another copy is left in place and listed as **keeps coming back**.
- After a remote purge, SRTL waits and checks every deleted remote file and folder again. Anything that is back is recorded as **came back** instead of deleted, shows in the review and dashboard again at once, is not re-requested, and is listed in the purge status window and job summary. The job ends as partly failed.
- Remote storage scans open every file they list, without reading it. A file that is not there is not counted, and one that cannot be checked keeps the state it had. The scan log counts them as **listed but not readable**.

### Added

- The purge status window and job summary count files deleted after another copy appeared, files that keep coming back, files that came back at the recheck, and files deleted but still listed, each with its own list.
- The orphan review marks files that came back after a purge, with the job number.
- **Recheck deleted remote files after** (2 minutes by default) and **Look for another copy after a remote delete** (off by default) under **Settings > Advanced > Cleanup**. Either can be turned off.

### Changed

- Release and security workflows use `docker/login-action` 4.7.0 and CodeQL 4.39.1.

## [0.1.5-beta.1] - 2026-11-10

Fixes from a security review, and held file restores and partial copy discards now work in the standard Docker setup. Database migration 31 adds two worker job types.

### Fixed

- **Restore** in the orphan holding area and **Discard partial copy** work in the standard Docker setup, where storage is mounted read-only into the API. Both now run in the worker as jobs, with progress, a log and an entry in the action record, and the page follows the job until it finishes. Each item is checked again when the job runs.

### Security

- Sign-in lockouts are tied to the username and the client together, so failed attempts from one address can no longer lock the real user out from another. A per-username guard slows clients that keep failing on a name under attack without refusing a client that has not failed. IPv6 clients are counted per /64 network.
- Every sign-in attempt is counted before its password is checked and refunded only if it succeeds, so parallel attempts cannot get past the limit, and a successful sign-in no longer clears failures that other attempts caused. A full lockout table drops unlocked entries first.
- At most two password checks run at once. Further sign-ins get 429 with `Retry-After` instead of piling up memory-heavy checks.
- The orphan holding area is checked folder by folder right before every move, restore and delete in it. A symlink or a folder that does not belong to SRTL anywhere on the way stops the change, so the end of a holding period can no longer delete anything outside the storage root. A restore never replaces a file that has appeared in the meantime.
- Orphan and damaged file purges check each file and folder by its real path immediately before moving or deleting it, including each file of a folder delete and the subtitles and artwork cleaned up after the last video in a folder.
- Release builds verify and test the code in a separate job with a read-only token, so the job that publishes images never runs npm install scripts. Checkouts no longer keep the token, the unused OIDC permission is gone, and stable and beta images are scanned before their version tag is pushed.
- `@fastify/static` is updated to 10.1.10, which resolves the moderate `glob` and `minimatch` advisories in the runtime dependencies.
- Forced update checks share a check already in progress and are limited per account.
- Now Playing shortens very long names reported by media servers, and hiding addresses for restricted accounts stays fast on long text.
- Signing out, or a different account signing in, clears everything the app had cached for the previous account.
- Plex sign-in and user discovery no longer save tokens if the server's address or token changes while they are running.

## [0.1.4] - 2026-11-09

Everything from 0.1.4-beta.1 to 0.1.4-beta.7. The beta sections below have the full detail.

### Added

- Radarr and Sonarr integrations, for any number of instances each: policy tags that follow SRTL storage policies, copy monitoring, size and runtime checks before copies, and optional webhooks that rescan only the affected title.
- Orphan review and purge for both storage locations. It lists every video nothing in the library links to, and folders left with no video. Labels say whether the title is in the library, whether its release is partly linked, and how its size compares with the linked file. Purges hold files in a restorable area or delete them, and recheck every file right before touching it. A purge job has a status window with live progress and its failures.
- Damaged file detection: hollow and partially hollow local files, with a **Library > Damaged files** view that can delete them.
- Optional re-requests: an orphan purge or damaged file delete can ask Radarr or Sonarr to search for a new copy.
- Accounts and roles: one owner plus admins and moderators, each with their own password, sessions and display preferences.
- Scheduled, verified database backups with **Back up now**.
- **Now Playing**: live Plex and Jellyfin streams with host load, and **Settings > Media servers** for shared Plex and Jellyfin connections.
- **Watch sync**: watched state and resume positions between Plex and Jellyfin per user pair.
- **Retry failed** for copy jobs, a daily full inventory scan, a default storage policy for new titles, `SRTL_EXTRA_SYMLINK_DIRS` for symlink folders kept by other tools, and **Discard partial copy** for interrupted copies.

### Changed

- The runtime is Node.js 26 LTS.
- Copies and audits check media much more strictly: source checks before every copy, and truncated or damaged files fail validation. An MKV missing only its last few KB is accepted with a warning.
- Search is forgiving everywhere: case, punctuation, word order and small typos no longer matter.
- The orphan review page is redesigned, and secondary buttons stand out from text across the app.
- Disc formats such as `.vob`, `.iso` and `.img` count as video, and a link to any file counts as use. Remote orphans are deleted immediately, since some remote FUSE mounts can't hold files.
- Purges need a complete symlink scan from the last 24 hours, and no longer ask for a typed confirmation phrase.
- Webhook events are batched per title, symlink scans are faster on large libraries, and Recent Jobs groups repeated jobs for the same title.

### Fixed

- Scans stop with a clear message when a storage root is unmounted or unreadable, instead of marking everything on it missing.
- Deleting folders on a remote FUSE mount works, one file at a time, and a failed purge is shown as failed with its first error.
- Files opened for a read check are always closed, which Node.js 26 requires.

### Security

- Every API route needs a signed-in account with the right role, first-run setup needs a one-time token, and sign-in has backoff and lockouts.
- Saved Plex tokens and Jellyfin, Radarr and Sonarr API keys are encrypted at rest with `SRTL_SECRET_KEY`.
- Outbound connections are limited to allowed addresses, reverse-proxy headers are trusted only from listed proxies, and error responses no longer leak internals.
- Dependencies and the container base image are updated to clear the known critical and high advisories.

### Upgrade notes

Upgrading from 0.1.3 applies database migrations up to 30 automatically. **Back up the database first**: migrations can't be undone by going back to an older image. Then check:

- **Docker installs must set `SRTL_SECRET_KEY`** (`openssl rand -base64 32`), and keep a copy apart from database backups.
- **Set `SRTL_BACKUP_HOST_PATH`** to a folder owned by `SRTL_UID`, outside your media roots, for scheduled backups.
- **`SRTL_TRUST_PROXY=true` is refused.** List your proxy's addresses instead, or `loopback`.
- **Plex, Jellyfin, Radarr or Sonarr on a loopback address** need `SRTL_OUTBOUND_ALLOW_CIDRS=private,public,loopback`.
- **Installs outside Docker** need Node.js 26 and the PostgreSQL 17 client tools.
- New passwords need at least 12 characters, and the API docs are off unless `SRTL_API_DOCS=true`.

## [0.1.4-beta.7] - 2026-11-09

### Added

- Orphan purge and damaged file delete jobs have a status window, like scans, copies and audits. Open it with the magnifier button in **Recent Jobs** or **View purge status** in **Logs**. It shows live progress with a progress bar, the file being worked on, deleted, held, already missing, failed and remaining counts, the rate and time left, and the first error. Failed items are listed with their reasons and held files with how long they are held, 100 at a time with **Load more**, and **Open holding area** goes to the restore list. **Logs** also shows the purge progress panel for the selected job. New API: `GET /api/jobs/:id/purge-items?outcome=failed|held&offset=&limit=` (up to 500 per page).

### Changed

- Purging all eligible orphans and deleting damaged files no longer ask you to type a confirmation phrase. The dialog still shows the count, size and mode, and the purge starts only when you press its button.

## [0.1.4-beta.6] - 2026-11-09

### Changed

- Disc formats count as video: DVD rips (`.vob`, `.ifo`, `.bup`), disc images (`.iso`, `.img`) and other containers such as `.divx`, `.rmvb`, `.ogm`, `.ogv`, `.asf`, `.f4v`, `.m2v` and `.evo`. DVD rip folders no longer show as folders with no video, and links to these files count as media links.
- The orphan review API leaves out anything a symlink uses, files and folders alike, instead of listing it as protected. It returns `skippedInUse`, with how many files and folders were left out and whether a library link or an extra symlink folder link holds them. This includes targets of symlinks in extra symlink folders. Purges still refuse these items.
- Search is forgiving everywhere: the orphan review, **Search work** on the dashboard, **Search current folder**, the storage policy title filter, **Logs**, and the Radarr and Sonarr title lists. Case, accents and punctuation no longer matter, so `Alpha Bravo` finds `Alpha.Bravo` and `Charlies Lab` finds `Charlie's Lab`. Words can come in any order, and longer words can have a typo: one in words of 5 to 8 letters, two in longer ones. Short words, episode codes such as `S01E02` and years still have to match exactly. An empty search shows the same list as before. The upgrade adds a search column to the symlink table (migration 30), which takes a few seconds on a large library.
- The orphan review page is redesigned so it can be read at a glance. A header gives the total that can be purged, with **How this works** and a separate **Purge all eligible** button. Video files, folders with no video and the holding area are separate tabs. Labels are coloured filter chips with counts, and their explanations sit behind an info button. Each row shows the file name first, with its folder and release state on one muted line, a label chip, and the size with an arrow against the linked file. Once anything is selected, a bar stays at the bottom of the screen with the count and size, **Hold 7 days** or **Delete now**, the Radarr or Sonarr re-request choice, **Clear** and **Purge selected**. Hold is the default on local storage. On remote storage, which cannot move files into the holding area, Hold is turned off with the reason and purges delete immediately. Protected and in-use files are counted instead of listed with checkboxes that could not be ticked. A purge job that fails or partly fails now shows a red banner with its first error, where it used to say it had finished.
- Secondary buttons now stand out from text and input fields across the app: they are raised, semibold and have their own background and border. Segmented controls show unselected options flat, so the selected one is clearer.

### Fixed

- Deleting folders with no video on some remote FUSE mounts failed with EIO and deleted nothing, because the mount refuses to remove a folder that still holds files. Folders are now deleted one file at a time, then the folders that held them, and a folder the mount already removed counts as gone. Only files the check right before the delete saw are touched, each with its own time limit. If one fails, the job says how many files went before it stopped.
- A link to any file, not only video, and a link to a folder now count as use when deciding orphans and folders with no video. Files under a linked folder are no longer listed as orphans, and purges check for a link to the folder or one above it right before each delete. The dashboard's orphan counts and the storage tree still only count exact links, so they can include files under a linked folder.
- An orphan purge job now records its first error, the file and the reason, in its progress beside the failed count, so a failed or partly failed purge can be shown as one without reading the log. The progress shape is the shared `OrphanPurgeJobProgress` type.

## [0.1.4-beta.5] - 2026-11-07

### Added

- Added `SRTL_EXTRA_SYMLINK_DIRS`, for folders of symlinks kept by other tools. Their targets show as still linked in the orphan review and purges refuse them, checking again right before each delete, and refusing altogether if a folder cannot be read. The folders need a read-only mount in the API and worker containers. See [Symlinks kept by other tools](docs/orphan-review.md#symlinks-kept-by-other-tools).
- Added **Retry failed** to copy jobs that finished with failed items, on the job's window, on **Logs** and in **Recent Jobs**. The label says how many items it will retry. It starts a new job through the same checks as any other copy and leaves the old job's history alone. Items that no longer need it are skipped, and it says how many and why: already copied by a later job, a link that has gone or changed, waiting for reconciliation, or already queued. If the original job replaced local files or deleted remote sources, it asks first, and neither happens unless you tick it. See [what a moderator's retry does](docs/accounts-and-sessions.md#roles).

### Changed

- The runtime is now Node.js 26, an LTS release. The container image uses the Node.js 26 bookworm-slim base and stays on the same Debian release and ffmpeg version.
- Orphan purges now need a complete symlink scan of every library folder that started in the last 24 hours. Before, rescanning one title made its whole folder look scanned. Rescans of single titles and scans that failed or were cancelled no longer count, and the warning names the folders to scan. Folders with nothing in them do not hold purges up. Damaged file deletes follow the same rule.
- The orphan review is easier to judge. Unlinked files are split into **Title is in the library**, **Title is in the library, episode is not linked** and **No title match**, a name comparison that the page says can be wrong. Each file shows whether its release is partly linked, and **Older or duplicate versions**, now **Other versions of linked titles**, shows how each file's size compares with the linked file and flags larger ones. The list can be filtered and sorted by all of these. The API keeps its existing fields, and adds `label` and the others beside them. See [Orphan review and purge](docs/orphan-review.md).

### Fixed

- Files opened for a read check are now always closed, including when a slow mount finishes opening one after its time limit, or when the second file of a byte comparison cannot be opened. Node.js 24 only warned about these, but Node.js 26 stops the process.
- Multi-episode names such as `S01E01E02` are now read as their episodes, in the orphan review. They were read as having no episode at all, so a multi-episode file was called an older version whenever anything of that show was linked. It now only is when every episode it holds has a linked file.

### Upgrade notes

Docker installs get Node.js 26 with the image. Installs outside Docker need Node.js 26 before updating.

## [0.1.4-beta.4] - 2026-11-06

### Added

- Added scheduled database backups in **Settings > Backups**: on by default, nightly at 03:30 server time, keeping 7, with a **Back up now** button, the last result, the next run, and a list of backups with their age, size and verified state. Each run is a job in Logs, and runs next to other jobs without using one of their slots. A backup counts only once its checksum and `pg_restore --list` pass, older ones are removed only after that, and at least two verified backups always stay. A failed or overdue backup, or a location that cannot be written, shows on every page and in `/api/health`. Restoring is done by hand, following the tested steps in the [database backups guide](docs/backups.md) (requires database migration 27).
- Added accounts and roles, so several people can help run an instance: one owner, plus admins and moderators, each with their own password, sessions and display preferences. **Settings > Accounts** adds, disables, deletes and resets accounts, changes roles, shows who created and changed what, and transfers ownership. Moderators can see the library, jobs and Now Playing, run scans and audits, retry jobs and copy titles to local. See [Accounts, Sessions And Security Activity](docs/accounts-and-sessions.md#roles).
- Added an option to re-request files when SRTL deletes them. Orphan purges now offer **Also ask Radarr or Sonarr to search for a new copy**, off for every delete until you tick it. The right instance, including a separate 4K one, clears its record of the file, monitors that movie or those exact episodes, and searches, at up to 6 searches a minute per instance (**Settings > Advanced**). The confirmation says which files cannot be re-requested and why, and damaged files and orphan reviews list each result, with a retry for any that failed. See [Radarr](docs/radarr.md#re-requesting-after-a-delete) and [Sonarr](docs/sonarr.md#re-requesting-after-a-delete).
- Added deleting from **Library > Damaged files**, including files that are still in the library, which had no way to be removed before. It follows the same rules as orphan purges: hold or delete now, restorable while held, and files changed in the last 24 hours or part of an unfinished copy are protected. A library file's symlink is removed with it and put back if the file is restored. Owners and admins only.

### Changed

- Display preferences in **Settings > User settings** now belong to each account. Accounts without their own read the ones saved before this version.
- Copies and audits now accept an MKV that is missing only its last few KB, up to 16 KiB less than its header declares, instead of failing it with `File ended prematurely` on every retry. The copy finishes with a warning that says how many bytes are missing, shown on the item and in the job's events, and an audit lists it under **Audit findings** as a warning. The job does not count as failed. A larger shortfall, another container, an MKV with an unknown size, any other structural error, and a copy that does not match its source all still fail.

### Fixed

- Fixed the **Library > Damaged files** link on the dashboard, which opened Library on its Overview tab instead of the Damaged files tab.

### Upgrade notes

The migration service applies database migrations 27, 28 and 29 automatically. Migration 28 makes your existing administrator the owner, keeping their password and sessions, so you stay signed in. On a new install, the account made during first-run setup is the owner.

Backups are on after the upgrade and start at the next 03:30.

- **Docker installs should create the backup folder.** Set `SRTL_BACKUP_HOST_PATH` in `.env` to a folder owned by `SRTL_UID`, outside your media roots. Without it, Compose creates `./backups` owned by root, and Settings > Backups says it cannot be written until you change the owner. A custom Compose file needs the same folder mounted at `/backups` in the worker.
- **Installs outside Docker need the PostgreSQL 17 client tools.** Install `pg_dump` and `pg_restore` version 17 or newer, and set `SRTL_PG_BIN_DIR` if they are not first on `PATH`. Backups go in `backups` inside `SRTL_DATA_DIR` unless `SRTL_BACKUP_DIR` says otherwise.
- **Keep `SRTL_SECRET_KEY` separately from the backups.** A backup cannot restore saved Plex tokens and API keys without it.

### Security

- The sign-in page no longer has a setup link, so it never appears on a server that is already set up. Browsers on the host or the local network still get the setup form on their own while no administrator exists. Anyone else opens `/setup`, an address printed in the API log with the setup token. It looks the same whether or not an administrator exists, and setup still needs the token. See [Accounts, sessions and security activity](docs/accounts-and-sessions.md).
- Every route now resolves to a required permission through one table, and a route with no entry is refused. Webhooks keep their own secret and have no role.
- There is always exactly one owner, enforced by the database as well as the app. Ownership moves only by a transfer that asks for the owner's password again, and leaves the previous owner an admin.
- New accounts and password resets set a temporary password, which opens nothing except the screen that replaces it. Disabling, deleting and resetting end that person's sessions at once, and a role change applies to their next request. A disabled account gets the same sign-in answer as a wrong password.
- Moderators receive no tokens, API keys, IP addresses, viewer locations, connection addresses, path settings or backup locations from any route, including through job logs, job data, error messages and the Now Playing stream. They do still see whether a stream is on the LAN or the WAN, and can read whether Now Playing's location lookup is on. A copy a moderator starts never deletes a file, whatever the settings say.
- Account, role and ownership changes are written to the security activity and the action audit, with who did what. Only owners and admins can read those logs.

## [0.1.4-beta.3] - 2026-11-03

### Added

- Added **Now Playing**, a live-only page in the main navigation: current Plex and Jellyfin streams with play method (hardware or CPU transcode, direct stream, direct play), source and output formats, transcode reasons, bandwidth, LAN or WAN, optional plex.tv location lookup, and whether each file plays from local or remote storage in SRTL; a pinned strip with stream counts, total bandwidth, and host CPU, RAM, network, and NVIDIA GPU sparklines; and Stop with a message (Plex needs Plex Pass). Nothing is stored. See the [Now Playing guide](docs/now-playing.md) for the optional Docker `/proc` mount and GPU setup.
- Added **Settings > Media servers**: Plex and Jellyfin connections now live in one shared place, with type, URL, status, and version for each server, plus add, edit, remove, Test connection, and Sign in with Plex. Watch sync uses these connections (its Servers tab becomes Users, for per-server user discovery), and a server that watch sync pairs still use cannot be removed. Existing watch sync servers move there with their ids, tokens, and status, so nothing needs to be signed in again (requires database migration 24). See the [media servers guide](docs/media-servers.md).

### Security

- Every API route now requires a signed-in admin unless it is explicitly public (sign-in, first-run setup, the liveness check, and the static app files) or a webhook with its secret, and the check runs before the request body is read.
- First-run setup now needs a one-time setup token. It is printed in the API log (`docker compose logs api | grep "Setup token"`) and saved as `setup-token` in the API data directory, or can be set with `SRTL_SETUP_TOKEN`. Whether setup is still pending is reported only to local clients. See [Accounts, sessions and security activity](docs/accounts-and-sessions.md).
- Hardened sign-in: per-username and per-address backoff with lockouts capped at 15 minutes and 1 hour, the same response and timing for unknown usernames and wrong passwords, no default username, a 12-character minimum for new and changed passwords, and a rate limit on account changes.
- Password hashes now record their scrypt parameters and use a higher cost. Older hashes are upgraded on the next sign-in.
- Sessions now end after 12 hours without activity and 14 days after sign-in (`SRTL_SESSION_IDLE_HOURS`, `SRTL_SESSION_MAX_AGE_DAYS`). **Settings > User settings** lists sessions with device, address and last activity, and can sign out one session or all others. Changing the username starts a new session. With secure cookies, the session cookie is named with the `__Host-` prefix.
- Added a security activity log for sign-ins, failures, lockouts, setup, password and username changes, ended sessions, removed media servers, and stopped Now Playing streams, shown read-only in **Settings > User settings** and kept for `SRTL_JOB_HISTORY_RETENTION_DAYS` (requires database migration 25).
- SRTL now records who started a copy or an orphan purge, discarded a partial copy, removed a media server or a Radarr or Sonarr instance, or stopped a Now Playing stream, with the time and the item IDs. Signed-in admins can read the record at `/api/system/action-audit`; copies and purges also note the requester in the job's event log. It needs no database migration.
- Saved Plex tokens and Jellyfin, Radarr and Sonarr API keys are now encrypted at rest with AES-256-GCM using `SRTL_SECRET_KEY` (requires database migration 26, which encrypts the existing values in place). SRTL refuses to start with a different key than the one that encrypted them; `SRTL_DISCARD_UNREADABLE_CREDENTIALS=true` removes only the unreadable credentials when the key is lost.
- A saved token or API key is only sent to the address it was entered for. Changing a Plex server's address signs that server out; Jellyfin, Radarr and Sonarr addresses already required their API key again.
- Added `SRTL_OUTBOUND_ALLOW_CIDRS` for the addresses SRTL may call for Plex, Jellyfin, Radarr and Sonarr. Loopback addresses are refused unless allowed, link-local and cloud metadata addresses are always refused, and every connection, including Now Playing sockets, goes to the address that was checked.
- Now Playing streams now close when their session signs out or expires, and are limited to 4 per session and 32 in total.
- `SRTL_TRUST_PROXY` now takes the addresses or CIDR ranges of your reverse proxies, or `loopback` for a proxy on the same host. Only those peers may set forwarding headers.
- Added `SRTL_PUBLIC_ORIGIN` for reverse-proxy installs. Changes from that origin are accepted, and an `https` origin turns on secure session cookies by default; `SRTL_COOKIE_SECURE=false` together with an `https` public origin is refused at startup. A plain `http` address listed in `SRTL_ALLOWED_ORIGINS` keeps working: sign-ins there use a plain session cookie, because browsers refuse secure ones over plain HTTP.
- `/api/health` and `/api/health/ready` now answer only direct local requests (such as a container health check) or a signed-in admin. `/api/health/live` stays public and returns only that the service is running.
- The API documentation at `/documentation` is now off unless `SRTL_API_DOCS=true`, whatever `NODE_ENV` is, and needs a signed-in admin when on.
- Requests without a session are limited to 600 a minute per client address (`SRTL_ANONYMOUS_REQUESTS_PER_MINUTE`), request bodies are limited to 256 KB except on the signed-in routes that need more (watch sync restore, large copy, audit and purge selections, bulk policy changes), and sign-in bodies to 16 KB.
- Unknown paths under `/api`, `/documentation` and `/assets` now always return a plain 404.
- Error responses no longer include stack traces, file paths, database text, or upstream response bodies. Expected failures keep their plain-language messages (for example "Radarr rejected the API key."); anything unexpected returns a generic message with a request ID, also sent as `X-Request-Id`, that matches the full error in the server log.
- Responses now send `Permissions-Policy`, deny framing (`X-Frame-Options: DENY`, `frame-ancestors 'none'`), and send `Strict-Transport-Security` without `includeSubDomains`.
- Added a [reverse proxy guide](docs/reverse-proxy.md) with Nginx Proxy Manager settings, Authentik forward-auth, brief Caddy and Traefik examples, and a checklist for exposing SRTL to the internet.

### Upgrade notes

The migration service applies database migrations 24, 25 and 26 automatically. Existing sessions keep working, and an existing session cookie moves to the `__Host-` name on its own. Before upgrading, check these:

- **`SRTL_TRUST_PROXY=true` is refused at startup.** Replace it with your proxy's addresses or CIDR ranges, for example `SRTL_TRUST_PROXY=192.168.1.10` or `SRTL_TRUST_PROXY=172.18.0.0/16`, or `loopback` for a proxy on the same host. `false` and an empty value are unchanged.
- **Docker installs must set `SRTL_SECRET_KEY`.** Generate it once with `openssl rand -base64 32` and add it to `.env` before upgrading; the compose file will not start without it. Keep a copy separately from your database dumps, for example in a password manager: a dump cannot be restored with its credentials without the same key. Outside Docker, a key is created once as `secret.key` in the data directory when none is set; back up that file separately as well.
- **Loopback connections need `SRTL_OUTBOUND_ALLOW_CIDRS`.** If Plex, Jellyfin, Radarr or Sonarr is reached at a loopback address such as `127.0.0.1` or `localhost`, set `SRTL_OUTBOUND_ALLOW_CIDRS=private,public,loopback`. LAN and internet addresses work without changes.
- **New installs need a setup token.** First-run setup asks for the token from the API log or the `setup-token` file in the data directory. Installs that already have an administrator are not affected.
- **New passwords need at least 12 characters.** Existing shorter passwords keep working until they are changed.
- **Changing a Plex server's address signs it out.** Use **Sign in with Plex** again or paste a token after the change.
- **The API docs are off by default.** Set `SRTL_API_DOCS=true` to serve `/documentation` to signed-in admins.

## [0.1.4-beta.2] - 2026-11-02

### Added

- Recent Jobs now collapses back-to-back finished jobs for the same title (for example repeated webhook-triggered rescans) into one row with a count, a combined status summary such as "3 jobs · 1 failed", and a chevron that expands the individual jobs with their usual actions. Only adjacent jobs of the same type and exactly one title created within 30 minutes of each other are grouped; running and queued jobs, multi-title jobs and whole-section jobs are never grouped.
- The dashboard Storage overview orphan counts are now links to the orphan review for that location (the total opens the first location, with a picker in Library). The review adds "Purge all eligible", which holds or deletes every unprotected orphan through the existing purge job, with leftover folders only when you opt in. A confirmation dialog shows the count, size, category breakdown, mode, and stale-inventory warnings, defaults to hold, and requires typing a phrase for deletes on remote storage and for any purge over 1,000 items. Purges over 50,000 items are queued as several jobs, and the dialog links to their progress.
- Added the Sonarr integration, replacing the "Coming soon" tab: any number of Sonarr instances, each owning SRTL Shows folders; two policy tags on series that follow SRTL storage policies, with review and import actions for conflicts; copy monitoring that unmonitors exactly the copied episodes when they reach Location 1 and monitors them again on the way back, as each file is verified, while the series stays monitored; Sonarr's episode file size in the pre-copy media check; and optional per-instance webhooks with a generated secret that rescan just the affected series folder. The copy dialog's monitoring checkbox now takes its default from the Radarr or Sonarr instance that owns the folder. See the [Sonarr guide](docs/sonarr.md).
- Added **Watch sync** between Plex and Jellyfin in Settings > Integrations: watched state and resume positions follow each user across both servers, one way or both ways per user pair. Items are matched by their exact SRTL symlink path, so titles never need to match. Plex connects with **Sign in with Plex** (PIN sign-in, two-factor friendly) and every user, including Home, managed, and friend accounts, syncs with their own server token; Jellyfin uses an API key. SRTL suggests pairs from similar names (such as `alex_03` and `Alex`), allows one-to-many pairs, and writes nothing for a pair until you approve its preview. A snapshot of the last synced state lets unwatched propagate and the newest change win without bouncing back. Checks every 5 minutes read only what changed; a weekly full reconciliation runs as a job. Each pair is isolated with retries, so one offline server never stops the others. Pairs can be paused, backed up, and restored, and an activity log lists every change. See the [watch sync guide](docs/watch-sync.md).
- Added partially hollow file detection. Local storage scans now read 24 evenly spaced 256 KB samples (about 6 MB) from files of 50 MB or more that have under 90% of their size stored on disk, and mark a file Damaged when 2 or more samples are all zeros. Files are only sampled when their size, modification time, or stored size changes, remote files are skipped, and read errors are recorded as unknown, never as damaged. Well-compressed files with no zero samples stay fine. Storage views show a Damaged pill, the orphan review counts damaged files, and a new Library > Damaged files view lists every hollow and damaged local file with its size, percent stored, zero samples, whether it is linked, and whether a remote copy exists, with a CSV export. Audits and the pre-copy source check use the same rules (requires database migration 23).
- Added a per-folder default storage policy for new titles in Settings > Library. Titles first seen after it is set (for example Seerr requests imported by Radarr) get Location 1 or Location 2 instead of staying unassigned, recorded with source `default`. Existing titles and existing policies are never changed, a movie that already has the opposite Radarr tag stays in review, and no copy starts automatically. **Apply to unassigned titles now** assigns the default to a folder's unassigned titles after a confirmation. See [Default Policy For New Titles](docs/default-policy.md).

### Changed

- Radarr and Sonarr webhooks now batch per title: events for one movie or series are processed together once it has been quiet for 10 seconds (at most 60 seconds after its first pending event), and queue a single rescan that every event links to. Deleting a season in Sonarr used to create two rescans for ten events; it now creates one, and the job log reads "Title refresh requested by Sonarr (10 events)". Movie and series "added" events only update the catalog and queue no rescan unless the title folder already holds media symlinks.

## [0.1.4-beta.1] - 2026-11-02

### Added

- Added an optional Radarr integration: two configurable policy tags follow SRTL storage policies (only those tags are added or removed), automatic or manual folder mapping, a policy preview with review and import actions, and optional webhook-triggered title rescans. See the [integration guide](docs/radarr.md).
- Added source media checks before every copy, in every verification profile: header and container signature, zero-filled start, end, and sampled regions, hollow (sparse placeholder) files, and a bounded ffprobe that requires a video stream, a duration, and a plausible bitrate. Junk sources fail before any bytes are transferred.
- Added Radarr size and runtime checks for mapped movies: a source smaller than Radarr's recorded file or under half of the movie's runtime is rejected as incomplete or a sample.
- Added orphan purge for both storage locations: a review panel groups orphans into older or duplicate versions, copy leftovers, titles no longer in the library, SRTL leftovers, and unlinked files, with sizes, bulk selection, and a stale-inventory warning. Purges run as durable jobs that recheck every file immediately before touching it, can hold files in a restorable `.srtl-purged` area for a configurable period or delete them immediately, and clean up subtitles, artwork, and empty folders with the last video in a folder.
- Added an option to delete the remote source after a verified, byte-compared copy to local when no other symlink uses it.
- Added Radarr copy monitoring: copies to Location 1 can unmonitor movies in Radarr and copies back to Location 2 can monitor them again, once every file of the movie reaches the destination. A checkbox beside copy buttons defaults to a setting in Settings > Integrations.
- Added a daily full inventory scan, on by default after 05:00 server time and configurable in Settings > Advanced. The worker queues it once a day through the configured folder scheduling, starting the day after the upgrade, and skips it while another scan is queued or running.
- Symlink scans now queue the remote storage scan, usually a few seconds, as a separate job by default, so new downloads are inventoried with the links that point to them.
- Added hollow file detection to storage scans: files of 50 MB or more with almost nothing stored on disk show a Hollow pill in storage views and are counted in the orphan review.
- Added "Folders with no video" to the orphan review: folders left with only subtitles, artwork, samples, or nothing at all. They can be held or deleted with the same purge job, which walks each folder again right before touching it and skips it if a video, symlink, unfinished copy, or recent change appears.
- The orphan review now warns when the storage inventory is unknown or more than 24 hours old. The warning does not block purges, which re-check every file.
- Added support for any number of Radarr instances, such as 1080p, 4K, anime, and remuxes. Each instance has its own connection, policy tag names, copy monitoring default, webhook URL and secret, preview, and activity, and owns the SRTL folders mapped to it; a folder can belong to only one instance. Instances synchronize independently, so one offline Radarr never delays the others. Copy monitoring and media checks use the instance that owns the copied folder. Settings > Integrations > Radarr lists all instances with their status, folders, and last sync, and can add, rename, and remove them. Removing an instance only forgets SRTL's records; tags and monitoring in Radarr are left unchanged. An existing Radarr connection becomes the first instance with its key, secret, and sync state intact, and its webhook URL keeps working.
- Added **Generate secret** to each Radarr instance's Webhooks tab. It fills in a random 43-character webhook secret, shows it once with a Copy button, and applies it when you save. Typing your own secret still works.
- Added a copyable `X-SRTL-Webhook-Secret` header key to each Radarr instance's Webhooks tab, next to the webhook URL and the secret value, each with its own Copy button.
- Turned Radarr webhook setup into seven numbered steps with inline Copy buttons, in the order the work is done. The steps stay open until the instance has a saved secret, then collapse, and the setup guide and `docs/radarr.md` list the same steps and the six triggers to enable.
- Copy buttons now work on plain HTTP installs, where the browser's clipboard API is unavailable, and the webhook URL has its own Copy button.
- Added a per-operation **Discard partial copy** action to Settings > Advanced > Copy recovery for copies interrupted mid-transfer. It previews the temporary file and its size, requires confirmation, and the server re-checks that no active job touches the media before deleting anything.

### Changed

- Radarr copy monitoring now updates each movie as soon as all of its files are copied and verified, instead of after the whole copy job ends, so long batches no longer leave copied movies monitored for hours. Each movie is updated once per copy and instance; the end-of-job pass still catches anything missed and lists titles that did not fully copy, and a job that fails on other titles or never finishes keeps the updates for titles that did copy. Terminating a copy now restores the monitoring of movies it had already changed, since their files are rolled back.
- Media validation after copies and in audits now fails truncated streams (playback ending before the stated duration), structural container errors, and bursts of damaged packets or decoding errors. Previously only ffmpeg's exit status was checked, which let truncated, half-zeroed, and partially corrupted files pass.
- Audits run the same source media checks before ffmpeg and report hollow or junk files directly.
- Symlink scans check up to twelve link targets at once, and scan results are written in batches. Scans of large libraries on NFS finish much sooner.
- Split the Radarr settings into tabs (Connection, Folder mappings, Policy sync, Copy monitoring, Webhooks, and Activity) under one persistent header with the status, enable toggle, and a single Save. Tabs with unsaved edits show a marker, a save blocked by an invalid field on a hidden tab switches to that tab, and the selected tab is remembered per browser.
- Sped up the orphan review on large libraries. Review queries now use set-based joins with indexed path columns, so a library with about 19,000 remote files and 72,000 links loads in under a second instead of about three minutes.

### Fixed

- Scans now stop with a clear message when a storage root they depend on is unreadable or empty, as an unmounted NFS share or FUSE mount is, instead of marking every link on it broken or every file on it missing.
- A read error on the NAS no longer fails a local storage scan. Unreadable folders are retried once at the end, reported as warnings, and their files are not marked missing.
- Links added after the last storage scan now resolve to a storage file: every symlink scan records the files its links point to, without marking any unseen file missing.
- Copy jobs that partially failed no longer leave the replaced local versions of their successful copies behind; upgrades now clean up the previous local file even when another item in the same job fails. Year-numbered seasons such as `S1941E38` are now matched when detecting earlier local versions.
- Mount checks now accept a FUSE or NFS mount whose listing fails partway through a large directory, since one readable entry proves it is mounted. The error is reported instead of the mount being treated as unmounted or empty, and storage walks keep the entries they read before the error without marking anything under the unscanned folder as missing.

### Security

- Cleared the critical and high npm advisories for Fastify, Zod, undici, the router's serializer, Vite, and related packages by updating runtime and development dependencies and refreshing the lockfile.
- Upgraded Vitest to 5 and jsdom to 30; jsdom 30 requires Node.js 24.15 or newer, which CI and release workflows already use.
- Pinned GitHub Actions to their newer releases, each checked against its release tag.
- Pinned a newer Node.js 24 bookworm-slim base image, so the container no longer ships the fixed critical and high vulnerabilities in Debian's perl and pcre2 packages.

## [0.1.3] - 2026-09-03

### Added

- Added an installable progressive web app shell with revisioned static caching, offline-aware startup, explicit update prompts, and mobile-safe application icons.
- Added a compact mobile interface with safe-area-aware navigation, an accessible drawer, touch-sized controls, card layouts for dense operational views, and responsive dialogs and progress screens.
- Added safe failed-copy symlink cleanup with per-link deletion, multi-selection, confirmation, server-side path revalidation, durable cleanup jobs, and audit events.

### Changed

- Extended parallel inventory scheduling across selected symlink folders, local folders, and the remote root so disjoint sources can run on separate worker slots up to the configured scan capacity.
- Reworked the dashboard and mobile navigation with clearer visual hierarchy, more compact controls, and responsive treatments for storage, jobs, logs, libraries, and settings.
- Updated supported application dependencies, Fastify, the pinned Node.js image, CodeQL, and the container build action.

### Fixed

- Scoped concurrent inventory reconciliation and durable resource claims by storage root, media kind, and local section so disjoint jobs can run together without marking one another's files missing or rewriting unrelated policy state.
- Prevented symlink discovery from failing when external library tools replace links during a scan, while retaining bounded refreshes and real filesystem error reporting.
- Prevented authenticated offline startup from stalling before the reconnect screen can render.
- Corrected inventory selection summaries so disabled or cleared sources do not contribute stale folder counts.
- Kept copy-progress fixtures, selected-title disclosures, mobile tooltips, long labels, and interactive job entries aligned with the real job scope and accessible UI behavior.

### Security

- Patched the newly disclosed `fast-uri` vulnerabilities by resolving the runtime dependency to 3.1.7 and 4.1.4, and updated Fastify to 5.12.1.
- Passed npm audit, dependency review, CodeQL, the full test/build/browser suite, and container vulnerability scanning before stable promotion.

## [0.1.3-beta.3] - 2026-09-01

### Added

- Added safe cleanup of symlinks left behind by failed copy jobs, with eligibility determined from durable copy-operation records and revalidated by the worker immediately before unlinking.
- Added per-item trash actions and multi-select cleanup controls directly in failed-copy progress details, including explicit confirmation and cleanup-job progress.
- Protected media and directories during cleanup: it only unlinks the selected managed symlink and refuses links that changed, were superseded, require reconciliation, or cannot be safely verified.

### Changed

- Made the mobile navigation drawer more compact, with reduced dead space, clearer hierarchy, and touch-sized controls.

### Fixed

- Corrected inventory-scan folder counts when a source such as Local files is not selected.

### Security

- Updated browser compatibility metadata to resolve the current high-severity Browserslist advisories used by the development toolchain.

## [0.1.3-beta.2] - 2026-08-12

### Added

- Added an installable progressive web app shell with manifest icons, revisioned static caching, offline-aware startup, and an explicit update prompt that never caches API responses or activates updates without confirmation.
- Added a compact mobile application shell with safe-area-aware top and bottom navigation, an accessible navigation drawer, mobile card layouts for dense operational tables, and touch-sized controls.
- Extended parallel inventory scheduling to queue each selected symlink folder, local folder, and the remote root as independent jobs up to the configured scan capacity.

### Changed

- Reworked the dashboard into clearer library-health, storage-overview, quick-action, section-summary, and recent-activity regions with consistent visual hierarchy and compact expandable scan and audit controls.
- Adapted job history, logs, storage policies, library trees, bulk controls, progress views, and selected-title details for narrow screens instead of relying on desktop tables and hover-only interactions.
- Made the mobile login, application dialogs, and long-running job views use dynamic viewport sizing, safe-area spacing, focus containment, scroll locking, and focus restoration.

### Fixed

- Prevented mobile dashboard tooltips, controls, and long labels from overflowing or being hidden behind persistent navigation.
- Prevented authenticated offline startup from stalling on setup checks before the reconnect screen can render.
- Prevented selected-title disclosures from reopening after dismissal and removed invalid nested interactive markup from job log entries.
- Scoped concurrent inventory reconciliation by storage root, media kind, and local section so one scan job cannot mark another job's files missing or rewrite unrelated storage policy state.
- Added durable inventory-scope claims so overlapping scans, copies, and audits remain serialized while disjoint symlink, local, and remote inventory jobs can run concurrently.

## [0.1.3-beta.1] - 2026-08-12

### Added

- Added a persisted inventory setting that can queue selected symlink folders as independent jobs, allowing disjoint folders to scan concurrently up to the configured scan-job capacity.

### Fixed

- Kept symlink scans running when external library tools remove or replace links during discovery, with one bounded refresh pass to capture replacements without hiding genuine filesystem errors.
- Scoped symlink-only folder scans by library section so they can run with work in unrelated sections while still waiting behind overlapping copies, rescans, and audits.

### Security

- Updated the transitive `nanoid` dependency to its patched release.

## [0.1.2] - 2026-08-04

### Added

- Added immutable database-backed job selections so large jobs retain exact, bounded title details without embedding unbounded link arrays in progress payloads.
- Added operator-assisted copy-reconciliation status and safe automatic recovery for journal entries whose current filesystem identity proves their final state.
- Added separate liveness and readiness health checks, periodic configurable terminal-history and expired-session retention, and indexes for worker, audit, and cleanup workloads.

### Changed

- Paginated audit findings, pushed library filters and inventory counts into Postgres, and removed per-result scanner lookups that made large libraries progressively slower.
- Frozen copy behavior when jobs are admitted, including explicit per-job overrides for source-title mismatches, so later settings changes cannot alter queued work.
- Hardened development synchronization with destination ownership checks, argv-safe transfer options, and a non-mutating dry-run mode.
- Decoupled per-file copy concurrency from job-slot count while retaining an explicit process-wide active-file ceiling, validated legacy integrity constraints, and pinned the PostgreSQL runtime image.
- Added configurable in-process worker slots and independent global, per-job-type, and copy-transfer concurrency limits without an arbitrary worker-count ceiling.
- Kept example deployments at one worker slot by default while honoring any positive `SRTL_WORKER_COUNT` value from `.env`.
- Allowed non-overlapping copy, audit, and targeted title-rescan work to run concurrently while broad scans and path migrations remain exclusive.
- Made targeted title rescans validate readable symlink targets, reconcile their exact storage files, and report persistent read failures.
- Retried transient source and transfer I/O failures before failing a copy.
- Matched administrator usernames case-insensitively for login and account conflicts while preserving display capitalization.
- Replaced layout-shifting dashboard action messages with responsive overlay notifications.
- Displayed a copy job's title directly when all selected links belong to one title, while retaining the title list for multi-title jobs.

### Fixed

- Isolated concurrent copy progress so one file transfer cannot leak totals or current-file details into another job or transfer.
- Prevented replaced destination files from being automatically reconciled unless their recorded identity still matches the durable copy journal.
- Closed legacy destination-only reconciliation journals when the original symlink is intact and no temporary or displaced artifacts remain, preserving the unlinked destination for normal conflict handling instead of indefinitely blocking retries.
- Persisted automatic copy-reconciliation resolutions so later service restarts and path checks cannot reactivate already-settled legacy journals.
- Cleared failed copy-submission state whenever the copy dialog selection changes so an earlier title's admission error cannot appear on a later title.
- Allowed superseded recovery records to age out with their terminal jobs while continuing to preserve genuinely unresolved copy state.
- Prevented queued jobs from being reinterpreted after section settings change, rejected malformed password hashes safely, expired stale sessions promptly, and surfaced corrupt stored settings instead of silently substituting defaults.
- Accepted selections beyond the former 1,000-link request limit and loaded large audit result sets incrementally in the interface.
- Prevented superseded legacy copy-reconciliation records from blocking newly scanned media while retaining exact media and managed-path safeguards for genuinely unresolved filesystem state.
- Limited newly queued scoped copy jobs to their actionable media so already satisfied title links no longer inflate job totals or selected-title details.
- Batched large selected-link title lookups and restored title tooltips for multi-link jobs without exceeding the API request limit.
- Derived storage-file assignment exclusively from current linked symlinks so unlinked files cannot remain assigned to a storage location.
- Reconciled legacy storage-file policies during migration and after scans or policy updates.
- Made queue admission, worker claims, stale-job recovery, and job updates lease-aware so overlapping or superseded workers cannot mutate the same job.
- Preserved immutable job resource scopes so later inventory changes cannot remove an active job's overlap protection.
- Scoped legacy failed-copy reconciliation locks to their exact media records and managed paths so newly scanned items from the same title can still be queued.
- Allowed filesystem-read-only scans and audits to run while terminal legacy copy records await reconciliation; path migration and exact conflicting mutations remain fenced.
- Loaded every page of dashboard work lists and made show and season copy actions server-scoped so large sections are never truncated to the first 250 links.
- Accepted routine FUSE and NFS remounts without a false path migration when the canonical path and stable mount signature are unchanged, while retaining exact identity checks during active mutations.

### Security

- Patched current high- and moderate-severity transitive dependency advisories in `fast-uri`, `brace-expansion`, `undici`, and `postcss`.
- Updated the pinned Docker registry login action to its hardened 4.6.0 release.

## [0.1.2-beta.4] - 2026-08-01

### Fixed

- Prevented superseded legacy copy-reconciliation records from blocking newly scanned media while retaining exact media and managed-path safeguards for genuinely unresolved filesystem state.
- Limited newly queued scoped copy jobs to their actionable media so already satisfied title links no longer inflate job totals or selected-title details.
- Batched large selected-link title lookups and restored title tooltips for multi-link jobs without exceeding the API request limit.
- Derived storage-file assignment exclusively from current linked symlinks so unlinked files cannot remain assigned to a storage location.
- Reconciled legacy storage-file policies during migration and after scans or policy updates.

## [0.1.2-beta.3] - 2026-07-31

### Changed

- Added configurable in-process worker slots and independent global, per-job-type, and copy-transfer concurrency limits without an arbitrary worker-count ceiling.
- Kept example deployments at one worker slot by default while honoring any positive `SRTL_WORKER_COUNT` value from `.env`.
- Allowed non-overlapping copy, audit, and targeted title-rescan work to run concurrently while broad scans and path migrations remain exclusive.

### Fixed

- Made queue admission, worker claims, stale-job recovery, and job updates lease-aware so overlapping or superseded workers cannot mutate the same job.
- Preserved immutable job resource scopes so later inventory changes cannot remove an active job's overlap protection.
- Scoped legacy failed-copy reconciliation locks to their exact media records and managed paths so newly scanned items from the same title can still be queued.
- Allowed filesystem-read-only scans and audits to run while terminal legacy copy records await reconciliation; path migration and exact conflicting mutations remain fenced.
- Loaded every page of dashboard work lists and made show and season copy actions server-scoped so large sections are never truncated to the first 250 links.
- Accepted routine FUSE and NFS remounts without a false path migration when the canonical path and stable mount signature are unchanged, while retaining exact identity checks during active mutations.

## [0.1.2-beta.2] - 2026-07-29

### Changed

- Made targeted title rescans validate readable symlink targets, reconcile their exact storage files, and report persistent read failures.
- Retried transient source and transfer I/O failures before failing a copy.
- Matched administrator usernames case-insensitively for login and account conflicts while preserving display capitalization.

## [0.1.2-beta.1] - 2026-07-27

### Changed

- Replaced layout-shifting dashboard action messages with responsive overlay notifications.
- Displayed a copy job's title directly when all selected links belong to one title, while retaining the title list for multi-title jobs.

## [0.1.1] - 2026-07-25

### Added

- Added persistent, scrollable summaries for completed and failed copy items, including single-file failures.
- Added complete job event timelines and automatic inventory refreshes after background work finishes.
- Added contributor database guidance, structured issue forms, and clearer beta setup documentation.

### Changed

- Reduced client startup work with Brotli/gzip responses, immutable hashed assets, and on-demand loading for library, job, history, logs, integration, and settings views.
- Updated the runtime to Node.js 24 LTS and refreshed supported application dependencies, Lucide icons, and pinned GitHub Actions.
- Improved copy-result presentation and kept open inventory work lists synchronized with completed scans and copies.

### Security

- Patched newly disclosed dependency vulnerabilities and kept unsupported TypeScript 7 upgrades out of automated update proposals until the lint toolchain supports them.
- Made path-migration rollback fail closed when a symlink changes during recovery.
- Required stable releases to match `main`, scan the published versioned image before promoting `latest`, upload CodeQL results, and use a pinned runtime base image.
- Refused empty or published-placeholder database passwords before application startup.

## [0.1.0] - 2026-07-14

### Added

- Guided first-run setup, inventory, policy assignment, audits, copy workflows, job timelines, and path-change recovery.
- Postgres-backed API and worker services with durable copy-operation journals.
- Production container, hardened Compose deployment, CI, browser smoke tests, and security analysis.

### Changed

- Storage policies now use stable location identities, while the interface presents each policy with its editable friendly name and reserves "Assign" for actions.
- Stable setup follows the `main` branch and `latest` image, and container publication requires an explicit validated release.

### Removed

- Removed the unused interactive setup script; deployment configuration remains the documented `.env` and Docker Compose flow.

### Security

- Added single-admin setup serialization, login throttling, strict session cookies, origin checks, response headers, filesystem containment, bounded child-process output, command timeouts, and non-root containers.
