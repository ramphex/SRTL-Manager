# Now Playing

**Now Playing** (in the main navigation) shows what is streaming right now on every Plex, Jellyfin, and Dupelix server connected in [Settings > Media servers](media-servers.md), together with the load on the SRTL host. It is live only: nothing is written to the database and there is no history. Without a connected server, the page links to Settings > Media servers.

## Quick glance

A strip pinned to the top of the page stays visible while you scroll through the streams.

- **Pills**: hardware transcodes, CPU transcodes, direct streams, direct plays, paused streams, and the total streaming bandwidth. Paused streams are counted in their pill but not in the bandwidth. When a Jellyfin stream transcodes video, a separate "engine not reported" pill counts it, because Jellyfin does not say whether that stream runs on the GPU.
- **CPU** and **RAM** of the SRTL host, each with a sparkline of the last five minutes. When a Plex server reports its own resource use (Plex Pass), the CPU card also shows Plex's figure.
- **Network**: total traffic in and out of the host across its physical interfaces. Loopback, Docker, veth, bridge, VM, tunnel, and VPN interfaces are left out, as are VLAN interfaces whose parent is already counted. Next to it, Plex's own LAN and WAN streaming rates from its bandwidth statistics (Plex Pass), averaged over the last 30 seconds. SRTL does not split host traffic into LAN and WAN.
- **GPU** (only when `nvidia-smi` works): utilization, encoder and decoder load, memory, and the number of encoder sessions, with a sparkline of the busiest engine.

Sparkline history is kept in memory while someone has the page open and is lost when everyone leaves or SRTL restarts.

## Servers

Below the strip, each connected server is a toggle with its type icon (Plex, Jellyfin, or Dupelix) and its connection status. All servers are on by default. Turning one off hides its streams and leaves them out of the pills; the host cards are never filtered. The choice is saved with your account, so it follows you to other browsers, and a server added later starts on. With every server off, the page says "No servers selected".

## Stream cards

Each stream shows the title (show, season, and episode for TV), the poster, the player, device, and platform, the SRTL source, and the position and whether it is playing, paused, or buffering.

Below that, the stream's technical details are folded into one line: the play method, the bandwidth, and the quality, such as **Transcode (HW)** `10.5 Mbps · 4K → 1080p`. Quality is a resolution label (4K, 1440p, 1080p, 720p, or SD for anything smaller); the arrow appears when a transcode changes it. The chevron next to the line shows the full details below and hides the line; it works with the keyboard too. Each card remembers whether it is expanded until the browser tab is closed, and new cards start folded.

The bottom row of each card shows the **user**, the **server** with its type icon, and the **location**: LAN or WAN, and the place when the lookup is on (see [Locations of client addresses](#locations-of-client-addresses)): "City, State" for a client in the United States (such as "Austin, Texas") and "City, Country" for everyone else. When a part is unknown it is left out, down to just the state and country, or the country alone. The client address is not printed on the card; hover over, focus, or tap the location to see it.

In detail:

- **Play method**:
  - Plex: any transcoded stream makes it a transcode; otherwise any copied stream makes it a direct stream; otherwise it is a direct play. A transcode that converts only the audio is still a transcode, and it always runs on the CPU. A video transcode counts as hardware when Plex reports a hardware encoder.
  - Jellyfin: the server's play method, refined by whether video and audio are copied. A "transcode" that copies both is a remux, shown as a direct stream.
  - Dupelix: each track's own decision when Dupelix reports it (any converted track makes a transcode, any copied one a direct stream), otherwise the session's route. A direct play or a stored version sent as it is is a direct play, a direct stream (new container, video untouched) is a direct stream, and a transcode is a transcode. A stream that converts only the audio counts as a transcode, as on Plex. A video transcode counts as hardware when Dupelix says its encoder is a hardware one, or names one (NVENC, Quick Sync, VAAPI, VideoToolbox and the like), and as CPU for a software one. Dupelix also reports a hardware decode, HDR tone mapping, the encoder speed, and whether the encoder is throttled.
- **Source and output**: codec, resolution, and HDR format of the original file and of what the player receives, subtitles (and whether they are burned in), and the container.
- **Why it transcodes**: Jellyfin reports its reasons. Plex does not, so SRTL derives them from the source and output streams and labels them "derived". Plex streams also show the transcoder speed and whether it is throttled.
- **Bandwidth**: Plex's reserved bandwidth for the stream; for Dupelix (API revision 167 and later), the rate Dupelix actually sent to the player over about the last 20 seconds, which drops to 0 while the player is buffered ahead and can trail the stream by a few seconds; otherwise an estimate from the bitrate (labelled). Placeholder values such as 2,147,483,647 are shown as unknown.
- **LAN or WAN** and the client address, in the bottom row (the address in the location's tooltip). Behind a reverse proxy, Jellyfin reports the proxy's address unless Jellyfin's known proxies are configured.
- **SRTL source**: whether the file plays from local storage (Location 1) or remote storage (Location 2), using the location names from Settings. SRTL maps the server's file path through the server's path prefix mappings to its symlink, then reads its own link and storage records. If a card says "Source unknown" or "Not in SRTL", check the mappings in Settings > Media servers. Nothing is read from disk. The label is settled when SRTL first sees the stream and stays until the stream ends, even when a copy points the link at another file in the meantime, because the media server keeps reading the file it opened. Two people watching the same title can therefore show different labels. It is looked up again when the stream moves to another file or episode, when a new playback starts, and when Plex starts a new transcode for it. A label SRTL could not settle yet is filled in later. The storage policy in its tooltip follows the current one within a few minutes. Labels stay in memory while nobody has Now Playing open, for up to 24 hours and 200 streams per server, so a stream that is still running when you come back keeps its label. SRTL can only use the current link for a stream it sees for the first time, such as after an SRTL restart. Jellyfin uses one session per device, so a title that was stopped and played again on the same device while nobody was watching this page looks like the same stream and keeps the earlier label.

Posters load through SRTL, so Plex tokens and Jellyfin and Dupelix API keys never reach the browser. For Dupelix, each stream carries signed artwork links (an episode without its own art carries its show's). They point at Dupelix's public HTTPS address even when SRTL reaches Dupelix on a local route, so SRTL follows a link on another address only over HTTPS and only when it has Dupelix's signed artwork path; any other link is ignored. SRTL picks a poster about the card's width, fetches it with the signed link alone (never the key), through the same outbound address rules as every other request and without following redirects, and keeps the picture until the link is due to expire, for at most six hours. When a stream carries no artwork and the key has **Browse the library** (`library.read`), SRTL looks the title up instead. Only Dupelix artwork paths are fetched this way.

## Stopping a stream

Owners and admins can stop a stream; moderators can only watch this page. The red X at the top right of a card (**Terminate the stream**) asks for confirmation with an editable message, sends it, and then checks whether the server still lists the stream. If it does, the dialog says so: some players ignore the request.

- **Plex**: needs an active Plex Pass on the account SRTL signed in with (the server owner). SRTL checks the subscription at plex.tv and caches the answer for a day (half an hour when inactive). Without Plex Pass, Stop is hidden on Plex streams and the server line says "Stop needs Plex Pass". Players that report no session id, such as Plexamp, cannot be stopped.
- **Jellyfin**: available when the client accepts remote control. SRTL sends the message (many clients ignore it) and then the stop command.
- **Dupelix**: available when Dupelix says the stream can be stopped and the API key has the Dupelix permission **Stop playback streams** (`activity.stop`). SRTL sends the message as plain text (up to 200 characters, control characters removed; apps may not show it) and Dupelix ends playback; the device stays signed in and shows the message on its next check-in. A guest's stream also needs **Let API keys created by this role include guests' streams** (`activity.guests`). Without the permission, the card's Stop is hidden; on a Dupelix server too old to stop streams, too.

## Locations of client addresses

When **Show where clients are** is on (the default, at the bottom of the page), SRTL looks up where each public client address is. Private, loopback, link-local, and CGNAT (100.64.0.0/10) addresses are never looked up anywhere. Each answer is cached in memory for a day (failures for ten minutes) and lookups never delay updates.

Where the answer comes from:

1. **The GeoLite2 City database**, which comes with SRTL (below). SRTL reads it on its own server, so the address goes nowhere. It names the city, the first subdivision (the state in the United States), and the country.
2. **plex.tv**, using the token of a connected Plex server, when no current copy of the database is available or the database has no city for the address. When the database knows the country but not the city, plex.tv's city is used only if plex.tv places the address in the same country (and the same region, when the database names one); otherwise the card shows the database's answer. Without a signed-in Plex server, plex.tv is never asked.

Without a current database, locations come from plex.tv alone, as in earlier versions. plex.tv's answers are often less precise; for example, a home connection can show up at its provider's data center.

### GeoLite2 City database

SRTL ships MaxMind's free GeoLite2 City database, so there is nothing to sign up for or set up. The image carries a compressed copy of the edition that was current when it was built, and SRTL unpacks it into memory at start (about 50 MB).

**Updates.** MaxMind publishes a new edition about twice a week. SRTL's GitHub repository republishes each one on its [`geolite2` release](https://github.com/ramphex/SRTL-Manager/releases/tag/geolite2), and SRTL looks there for a newer edition once a week, and daily while its copy is more than a week old. A check reads a small description of the edition first and downloads the database (about 20 MB) only when it is newer. Every download is checked against the release's SHA-256 checksum and opened before it is used, and it is kept in `SRTL_GEOIP_DIR` (below), so a restart does not repeat it. SRTL always uses the newest copy it has, the bundled one or the downloaded one, and removes a downloaded copy once the image brings a newer one. A failed check leaves the copy in use as it was. These requests go to github.com only; no key or account is involved, and nothing about your server or clients is sent.

**Age limit.** MaxMind's GeoLite license asks that an edition stop being used within 30 days of a newer one. SRTL therefore never uses a copy built more than 35 days ago: when the newest copy it has passes that age, SRTL stops using it, deletes it if it was downloaded, logs a warning, and locations come from plex.tv until a newer edition arrives. An install that cannot reach github.com keeps using the bundled copy for at most 35 days after it was built, then falls back to plex.tv; updating SRTL brings a new bundled copy.

Updated copies are kept in `SRTL_GEOIP_DIR`:

- **Docker Compose:** `/geoip` in the API container, the host folder `SRTL_GEOIP_HOST_PATH` (default `./geoip` next to `docker-compose.yml`). Create it before starting, owned by `SRTL_UID`, as for backups: `mkdir -p geoip && chown "$SRTL_UID:$SRTL_GID" geoip`. If Docker creates it, it belongs to root and SRTL cannot write to it. Without this mount, updates land in the container's temporary folder and are downloaded again after a restart.
- **Outside Docker:** `geoip` in the data directory (`SRTL_DATA_DIR`) unless `SRTL_GEOIP_DIR` names another absolute path. A source checkout has no bundled copy, so it downloads the database from the release at its first check.

When location lookups are turned off, SRTL does not check for updates.

This product includes GeoLite Data created by MaxMind, available from [maxmind.com](https://www.maxmind.com). The GeoLite data is licensed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) and MaxMind's [GeoLite End User License Agreement](https://www.maxmind.com/en/geolite2/eula). SRTL shows this notice under **Settings > About**, and the image keeps it next to the database, in `/app/geolite2/NOTICE`.

## How updates arrive

Upstream connections run only while at least one browser has Now Playing open, and stop about 15 seconds after the last one leaves.

- SRTL listens to Plex's notification socket, Jellyfin's session socket, and Dupelix's activity stream for changes, and polls each server every 30 seconds as a safety net. When the connection cannot be opened, or drops, it polls every 5 seconds and tries again later. The server line shows **Live** while the connection is up and **Polling** while it is not.
- Dupelix's activity stream (`/api/v1/activity/stream`, server-sent events) carries the sessions themselves: a full list when it connects, then each session's new state as it changes (about twice a second at most), then its end. Plays, pauses and stops show within about a second, with no poll in between. SRTL keeps one stream per Dupelix server, closes it before opening another, and when it reconnects asks Dupelix to replay what changed since the last event it received; when Dupelix no longer can, it sends the full list again. A stream with no data or keep-alive for 45 seconds counts as dead. An answer that ends before sending anything, or that is not an event stream, counts as a failed connection, so SRTL backs off instead of reconnecting at once. Event ids are passed back to Dupelix exactly as received. A Dupelix older than API revision 152 has no stream and is polled every 5 seconds, which is normal for it. When Dupelix refuses the key on the stream (an expired or revoked key, or one that lost **See who is watching**), SRTL stops trying and shows the same message as a refused poll.
- After three failed requests in a row a server is marked **Unreachable**, its streams are cleared, and polling backs off up to two minutes. A rejected token shows "Plex token invalid — sign in again in Settings > Media servers" (or the Jellyfin or Dupelix equivalent; for Dupelix the message names the permission the key needs).
- The browser receives updates over server-sent events from `/api/now-playing/events`. Every route requires the normal admin sign-in. One sign-in can hold four of these open, one account eight, and SRTL 32 in all, four of which only accounts that manage settings can use. A closed tab gives its place back at once.
- SRTL sends the Plex and Jellyfin sockets their key in a header. Only when the server refuses that (HTTP 401 or 403) does it try the key in the address, which some servers need.

## Docker: host network totals

Inside a container, SRTL only sees the container's own network interfaces, and the card is labelled **container traffic only**. To show the host's totals, mount the host's `/proc` read-only into the API container:

```yaml
  api:
    volumes:
      - /proc:/host/proc:ro
```

SRTL then reads `/host/proc/1/net/dev` (the host's network namespace). No extra privileges are needed. If the host mounts `/proc` with `hidepid`, the file is not readable by SRTL's user and the card falls back to container traffic. Bonded interfaces count both the bond and its members; the figure is then doubled.

## Docker: NVIDIA GPU card

The GPU card appears when `nvidia-smi` runs inside the API container. With the NVIDIA Container Toolkit installed on the host, give the API container the `utility` capability, which provides `nvidia-smi` and NVML:

```yaml
  api:
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: all
              capabilities: [utility]
```

or, with the older runtime setting, `runtime: nvidia` plus the environment variables `NVIDIA_VISIBLE_DEVICES=all` and `NVIDIA_DRIVER_CAPABILITIES=utility`. SRTL never transcodes, so it does not need the `video` or `compute` capabilities. `nvidia-smi` runs once per sample (every 3 seconds) with a 2.5-second timeout, only while the page is open. When it is missing or fails, the card is hidden and SRTL checks again ten minutes later.

The GPU figures cover the whole GPU, so they include Plex, Jellyfin, and anything else using it.

## Credits

The server type icons are the Plex and Jellyfin glyphs from [Simple Icons](https://simpleicons.org) (CC0). Plex and Jellyfin names and logos are trademarks of their respective owners, used only to identify the server type.

## Dupelix

What a Dupelix card shows depends on what the Dupelix server reports. Current servers (API revision 148 and later) send the pause and buffering state, duration, show, season and episode, poster, source and output media, per-track decisions, hardware encode and decode, HDR tone mapping, encoder speed and throttling, how far ahead the stream is prepared, the network, and whether the stream can be stopped. Older ones send only the user, device, title, route, encoder, output height, and position, and their cards leave the rest out instead of guessing. Only active sessions are shown; a value SRTL does not know yet, such as a new route or decision, is left out rather than guessed.

- **Who is watching**: the account and profile, as "Account (Profile)" when they differ. When someone watches on another account's device sign-in, the card adds "signed in as" that account.

- **Client address, location, and LAN or WAN** need the Dupelix permission **See playback client IP addresses** (`activity.network`) on the key, or the location is left out. Without the address, LAN or WAN still shows when Dupelix says whether the client is local.
- **Bandwidth** is the send rate Dupelix reports (revision 167 and later); an older Dupelix gets a bitrate estimate instead.
- **SRTL source** needs **See the file each stream plays** (`activity.paths`), which only an administrator's key can carry. With it, Dupelix sends the library path it opens for each stream (for a title with several versions, the one playing), and SRTL maps it through the server's path prefix mappings to its links like a Plex or Jellyfin path; when Dupelix sees the library at the same path as SRTL, no mapping is needed. Without the permission, or when Dupelix does not know the path, the card shows no local or remote badge.
- **Stop** needs **Stop playback streams** (`activity.stop`), as above.
- **Guest profiles** appear only with **Let API keys created by this role include guests' streams** (`activity.guests`), which stopping a guest's stream also needs.

SRTL reads each detail as soon as Dupelix sends it.
