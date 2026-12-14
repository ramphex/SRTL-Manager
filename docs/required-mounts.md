# Required mounts

`SRTL_REQUIRED_MOUNTS` names the mounts SRTL's file work needs: the NAS share,
a remote mount, and so on. While any of them is down, SRTL pauses its scans,
audits, copies and purges, so a missing mount is never read as missing files.
It works on its own, with or without [stack management](stack-management.md).
Left unset, nothing changes.

```
SRTL_REQUIRED_MOUNTS=/mnt/storage/nas,/mnt/storage/remote:library
```

- A comma-separated list of absolute paths, as SRTL's containers see them.
- After a path, `:folder` names a folder under the mount that must exist and
  hold at least one entry. Use it for a mount that can be up but empty, as some
  FUSE mounts are while they connect.

## When a mount counts as up

- The path is a mount point. A plain folder, which is what an unmounted share
  leaves behind, does not count.
- The folder after `:`, if set, exists and is not empty.
- The check answers within 10 seconds.

When a container gets the mount point itself as a bind mount, as the default
`docker-compose.yml` does with the storage roots, that path is always a mount
point inside the container, mounted or not. Name a folder after `:` then, so an
empty folder left by an unmounted share still counts as down.

Each check runs in its own short-lived process. A hung NFS or FUSE mount can
only block that process, never SRTL's worker or web server. A check that does
not answer in time counts as down. While it is still stuck, that mount is
reported as not answering without starting another check.

## While a mount is down

- The worker claims no scans, audits, copies, purges, restores, path migrations
  or Radarr and Sonarr disk checks. The background file header check waits too.
- A running job of those kinds is stopped and requeued, with the event "Storage
  mount /mnt/storage/nas is down (not mounted); job paused and requeued until it
  is back". It is not failed or cancelled. Copies keep their completed files and
  resume where they stopped.
- A scan checks the mounts once more, uncached, right before it writes its
  results. If one dropped in the meantime, the scan is requeued and writes
  nothing.
- Held orphans are not deleted at the end of their holding period until the
  mounts are back.
- Watch sync, database backups, and Radarr and Sonarr synchronization go on.
- The web page keeps working. The dashboard's Status box has a **Storage** line,
  and with stack management on, the Stacks page shows each mount next to the
  stack that provides it.

SRTL also checks its storage paths for changes only once every required mount
is up. A mount that has not come up yet would otherwise look like a moved
storage root. Until that first check, file work waits as well.

## Mounts that come up after SRTL

SRTL can start before its mounts. With stack management it starts first at
boot. For a mount that appears later to show up inside the containers:

- Bind the folder that contains the mount, not the mount itself, into both
  `api` and `worker`, with `rslave` propagation. For example, in
  `docker-compose.override.yml`:

  ```yaml
  services:
    api:
      volumes: !override
        - /mnt/storage:/mnt/storage:ro,rslave
        # ... the rest of the api's volumes ...
    worker:
      volumes: !override
        - /mnt/storage:/mnt/storage:rslave
        # ... the rest of the worker's volumes ...
  ```

- The host folder must sit on a shared mount: `findmnt -o TARGET,PROPAGATION /`
  shows `shared` on most systemd hosts.
- Do not make `api` or `worker` wait for the mounts in their `command`. Required
  mounts replace such a wait, and an `api` that waits cannot serve the page you
  would use to start what is missing.
