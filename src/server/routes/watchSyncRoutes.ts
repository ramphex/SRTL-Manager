import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Db } from "../db/database";
import type { JobRunner } from "../jobs/jobRunner";
import { changedFields, recordActionAudit, recordFieldChanges } from "../lib/actionAudit";
import type { WatchSyncState } from "../../shared/watchSync";
import {
  approveWatchSyncPair,
  createWatchSyncPair,
  discoverWatchSyncUsers,
  exportWatchSyncBackup,
  getWatchSyncState,
  listWatchSyncActivity,
  removeWatchSyncPair,
  saveWatchSyncSettings,
  setWatchSyncPaused,
  updateWatchSyncPair,
  watchSyncBackupSchema,
  watchSyncPairExists,
  watchSyncServerIdSchema,
  watchSyncSettingsSchema,
  writeCursor
} from "../lib/watchSync";
import { idSchema } from "../requestIds";

const serverParams = z.object({ serverId: watchSyncServerIdSchema });
const pairParams = z.object({ pairId: idSchema });
const remoteRateLimit = { rateLimit: { max: 20, timeWindow: "1 minute" } };

export function registerWatchSyncRoutes(app: FastifyInstance, db: Db, jobs: JobRunner): void {
  const serverId = (request: FastifyRequest) => serverParams.parse(request.params).serverId;
  const pairId = (request: FastifyRequest) => pairParams.parse(request.params).pairId;
  const base = "/api/settings/watch-sync";
  const recordSettings = (request: FastifyRequest, fields: string[]) =>
    recordFieldChanges(db, request, { action: "watch_sync.settings_change", summary: "Changed watch sync settings", targets: {}, fields: fields.filter((field) => field !== "revision" && field !== "lastReconcileAt") });

  app.get(base, async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return getWatchSyncState(db);
  });
  app.put(base, async (request) => {
    const body = watchSyncSettingsSchema.parse(request.body);
    const { settings: before } = await getWatchSyncState(db);
    const state = await saveWatchSyncSettings(db, body);
    await recordSettings(request, changedFields(before, state.settings));
    return state;
  });
  app.post(`${base}/pause`, async (request) => {
    const { paused } = z.object({ paused: z.boolean() }).parse(request.body);
    const { settings: before } = await getWatchSyncState(db);
    const state = await setWatchSyncPaused(db, paused);
    await recordSettings(request, changedFields(before, state.settings));
    return state;
  });
  app.post(`${base}/reconcile`, async () => {
    const state = await getWatchSyncState(db);
    const pairIds = state.pairs.filter((pair) => pair.approvedAt && pair.enabled && !pair.paused).map((pair) => pair.id);
    if (!pairIds.length) return { jobId: null };
    return { jobId: await jobs.startWatchSync({ mode: "reconcile", pairIds }) };
  });
  app.get(`${base}/activity`, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const query = z.object({ pairId: idSchema.optional(), limit: z.coerce.number().int().min(1).max(1000).optional() }).parse(request.query);
    return { entries: await listWatchSyncActivity(db, query.pairId ?? null, query.limit) };
  });

  // Connections live in Settings > Media servers (/api/media-servers); watch sync only reads each server's users.
  app.post(`${base}/servers/:serverId/discover`, { config: remoteRateLimit }, async (request) => discoverWatchSyncUsers(db, serverId(request)));

  app.post(`${base}/pairs`, async (request) => {
    const known = new Set((await getWatchSyncState(db)).pairs.map((pair) => pair.id));
    const state = await createWatchSyncPair(db, request.body as never);
    const pairIds = state.pairs.map((pair) => pair.id).filter((id) => !known.has(id));
    await recordActionAudit(db, request, { action: "watch_sync.pair_add", summary: "Added a watch sync pair", targets: { pairIds } });
    return state;
  });
  app.put(`${base}/pairs/:pairId`, async (request) => {
    const id = pairId(request);
    const pairOf = (state: WatchSyncState) => {
      const pair = state.pairs.find((entry) => entry.id === id);
      return pair ? { enabled: pair.enabled, paused: pair.paused, direction: pair.direction, syncWatched: pair.syncWatched, syncPosition: pair.syncPosition } : {};
    };
    const before = pairOf(await getWatchSyncState(db));
    const state = await updateWatchSyncPair(db, id, request.body as never);
    await recordFieldChanges(db, request, { action: "watch_sync.pair_update", summary: "Changed a watch sync pair", targets: { pairId: id }, fields: changedFields(before, pairOf(state)) });
    return state;
  });
  app.delete(`${base}/pairs/:pairId`, async (request) => {
    const id = pairId(request);
    const state = await removeWatchSyncPair(db, id);
    await recordActionAudit(db, request, { action: "watch_sync.pair_remove", summary: "Removed a watch sync pair", targets: { pairId: id } });
    return state;
  });
  app.post(`${base}/pairs/:pairId/preview`, async (request) => {
    const id = pairId(request);
    await watchSyncPairExists(db, id);
    return { jobId: await jobs.startWatchSync({ mode: "preview", pairIds: [id] }) };
  });
  app.post(`${base}/pairs/:pairId/approve`, async (request) => {
    const pair = await approveWatchSyncPair(db, pairId(request));
    const jobId = await jobs.startWatchSync({ mode: "reconcile", pairIds: [pair.id] });
    await recordActionAudit(db, request, { action: "watch_sync.pair_approve", summary: "Approved a watch sync pair", targets: { pairId: pair.id, jobId } });
    return { jobId };
  });
  app.post(`${base}/pairs/:pairId/sync`, async (request) => {
    const id = pairId(request);
    await watchSyncPairExists(db, id);
    return { jobId: await jobs.startWatchSync({ mode: "reconcile", pairIds: [id] }) };
  });
  app.get(`${base}/pairs/:pairId/backup`, async (request, reply) => {
    const backup = await exportWatchSyncBackup(db, pairId(request));
    reply.header("Cache-Control", "no-store");
    reply.header("Content-Disposition", `attachment; filename="srtl-watch-state-${pairId(request)}.json"`);
    return backup;
  });
  app.post(`${base}/pairs/:pairId/restore`, { bodyLimit: 64 * 1024 * 1024 }, async (request) => {
    const id = pairId(request);
    await watchSyncPairExists(db, id);
    const body = z.object({ side: z.enum(["plex", "jellyfin"]), backup: watchSyncBackupSchema }).parse(request.body);
    const backupKey = `restore:${randomUUID()}`;
    await writeCursor(db, backupKey, JSON.stringify(body.backup));
    const jobId = await jobs.startWatchSync({ mode: "restore", pairIds: [id], restore: { side: body.side, backupKey } });
    await recordActionAudit(db, request, { action: "watch_sync.pair_restore", summary: "Restored a watch sync backup", targets: { pairId: id, jobId } });
    return { jobId };
  });
}
