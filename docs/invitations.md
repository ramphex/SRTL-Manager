# Invitations

Invitations let you send someone a link that gives them access to your Plex and Jellyfin servers. Opening the link shows a small join page. On Jellyfin they choose a username and password, and SRTL creates the account. On Plex they sign in with their own Plex account, and SRTL shares the libraries with it. Either way they get only the libraries the invite names.

The feature is off by default. It uses the Plex and Jellyfin servers already connected in **Settings > Media servers** (see the [media servers guide](media-servers.md)) and stores no new server credentials.

## Turning it on

Add to `.env`, then `docker compose up -d`:

```
SRTL_INVITES=true
# The public address of the join page, if it has its own hostname (recommended):
SRTL_JOIN_ORIGIN=https://join.example.com
```

- `SRTL_INVITES=true` adds **Invites** to the menu and turns on the `/join` page and its `/api/join` routes. With it off, none of them exist.
- `SRTL_JOIN_ORIGIN` is the address copied links start with, and the only other origin allowed to call `/api/join`. Leave it empty to copy links with the address you are using SRTL from.

Every account role can manage invites (the `invites.manage` permission in [accounts and sessions](accounts-and-sessions.md)).

Before you create an invite, each server needs its owner connection in Settings > Media servers:

- **Plex:** signed in with **Sign in with Plex** as the account that owns the server. SRTL shares libraries with that account's token.
- **Jellyfin:** an API key from **Dashboard > API Keys**. SRTL creates and disables users with it.

A server without one is shown in the invite form but cannot be picked.

## Creating an invite

Open **Invites > New invite** and choose:

- **Servers and libraries:** one Plex server, one Jellyfin server, or one of each, and at least one library on each. The person must join every server the invite names.
- **Link expires after:** 1, 7 or 30 days, or never.
- **Uses:** how many people can join with the link. Leave it empty for no limit.
- **Access lasts (days):** how long each person keeps access after joining. Leave it empty to keep access until you remove it.

SRTL shows the link once the invite is created, and **Copy link** in the Invites list copies it again. **Revoke** stops a link at once; people who already joined keep their access.

Disabling or deleting an SRTL account revokes the links it made. Enabling the account again does not bring them back. People who joined with them keep their access.

A link that is wrong, expired, used up or revoked gets the same "This invite link is not valid." answer, so the page never tells a visitor which links exist.

## What the person sees

The join page shows one step per server, then **Join**:

- **Jellyfin:** a username, password and password confirmation. Usernames start with a letter or digit and may use letters, digits, `.`, `_`, `-` and `@`. Passwords need at least 8 characters. A taken username is refused before anything is created.
- **Plex:** **Sign in with Plex** opens the Plex sign-in in a new tab. Once they approve it, the page shows their Plex username. An account the server is already shared with, or the server owner's own account, is refused.

When they join, SRTL:

1. Creates the Jellyfin user with access to only the invited libraries. The user is not an administrator and is hidden from the Jellyfin sign-in screen, so they type their username.
2. Shares the invited Plex libraries with their Plex account and accepts the share for them. If accepting does not work, the page asks them to accept the invite in Plex.
3. If either step fails, undoes what it already did and gives the use back to the link.

If a server cannot be reached to undo its part, or SRTL is stopped in the middle of a join, the person is listed under **Joined people** as **Join failed** and SRTL keeps trying: every minute for the first hour, then every 10 minutes. The entry goes away once nothing is left. **Remove access** tries at once. A Jellyfin account SRTL can only recognise by its name afterwards is disabled, not deleted.

The page then shows **You're in** and your Get started text.

## The Get started page

Edit it under **Invites > Joined people > Get started page**. It is plain text, never HTML:

```
# Welcome
Install the app on your TV or phone, then sign in with the account you just made.

- [Jellyfin apps](https://jellyfin.org/downloads/)
- [Plex apps](https://www.plex.tv/media-server-downloads/#plex-app)
```

- A line starting with `# ` is a heading.
- A line starting with `- ` is a list item.
- A blank line ends a paragraph.
- `[label](https://...)` is a link. Only `http` and `https` links work; anything else is shown as text. Links open in a new tab.

## Joined people

**Joined people** lists everyone who joined, with their account on each server, when they joined and when access ends.

**Remove access** asks first, then:

- **Jellyfin:** disables the account. It is not deleted, so you can turn it back on in Jellyfin.
- **Plex:** removes this server's share from their account. Your Plex friendship with them and any other server you share are left alone.

When an account lifetime runs out, the worker removes access the same way. It looks every minute, and when someone is due it starts an **Invite access check** job, listed in Jobs. The check keeps running even with `SRTL_INVITES` off, so turning the feature off never lengthens anyone's access. If removal fails on a server (it was offline, for example), the person is shown with **Removal failed** and SRTL tries again an hour later.

Someone whose access was removed or ran out cannot join again through the same link. A new invite lets them back in. SRTL recognises a returning Plex account, but anyone can pick a new Jellyfin username. So when a link gives access to Jellyfin alone, removing someone who joined with it, or their access running out, also revokes that link.

A media server that invites or joined accounts still use cannot be removed from Settings > Media servers. Revoke those invites and remove that access first.

## Watch sync

When someone joins both a Plex server and a Jellyfin server, SRTL adds both accounts to [watch sync](watch-sync.md) and creates a pair between them, syncing both ways. Like any new pair, it needs a preview and your approval in **Settings > Integrations > Watch sync** before it writes anything. If the Plex share was not accepted yet, the Plex user waits as unavailable until you run **Discover users** after they accept.

Removing access turns the pair off.

## Exposing the join page

Only the join page should be reachable from the internet. Give it its own hostname, such as `join.example.com`, that forwards only these paths to SRTL:

- `/join/` (the page)
- `/api/join` (its API)
- `/assets/` (the page's script and styles)

The [reverse proxy guide](reverse-proxy.md#the-public-join-page) has an Nginx Proxy Manager example and a Caddy one. Keep the admin address behind your usual second sign-in.

What the join routes do to stay safe on the internet:

- They read no session and set no cookies. A separate hostname also means the admin session cookie is never sent to them.
- Each has its own request limit per client address, and an address that tries many wrong codes waits longer and longer, up to an hour.
- A code is 22 random characters (128 bits). SRTL stores only its hash for lookup and an encrypted copy for **Copy link**, compares codes in constant time, and keeps codes out of its logs.
- The code travels in the request body, not in API addresses, and the page sends no referrer.
- The page learns only which kinds of server an invite grants. Server names, addresses and library names never reach it.

## Adding another server type

Each server type an invite can grant is a provider in `src/server/lib/invitations/providers.ts`:

- `libraries`: what the invite form lists.
- `check`: refuses a join early, before anything is created anywhere.
- `grant`: gives access. It reports when it is about to send the request that creates something, and what was created, so SRTL knows what a failed join may have left.
- `undo`: takes back what a failed join made, or may have made. It can run long after the join, so it must never touch an account the join did not make.
- `remove`: ends access, or withdraws a sign-up invite nobody used.
- `resolvePending` (optional, not used by Plex or Jellyfin): for a server where people create their own account. `grant` then returns no account id, a reference to the server's own sign-up invite and a link, and the join page shows **Finish signing up**. SRTL keeps that account as pending, with no id. Calling `resolvePending` from the invite access check, to fill in who signed up, comes with the first provider that needs it.

SRTL keeps one account per server for each person, with its own id and state (pending, active, removed or removal failed), so an invite can grant any mix of servers and access is removed server by server. To add a type, add its kind to `inviteServerKinds` in `src/shared/invitations.ts`. TypeScript then points at every place that needs it: the provider, the step on the join page and the removal wording.
