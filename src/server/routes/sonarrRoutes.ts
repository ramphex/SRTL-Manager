import type { FastifyInstance, FastifyRequest } from "fastify";
import { clientBucket } from "../clientAddress";
import { z, ZodError } from "zod";
import type { Db } from "../db/database";
import { arrChangedFields } from "../lib/arrInstances";
import { recordActionAudit, recordFieldChanges } from "../lib/actionAudit";
import { createSonarrInstance, getSonarrCopyDefaults, getSonarrOverview, getSonarrState, reconcileSonarrSeries, receiveSonarrWebhook, refreshSonarr, removeSonarrInstance, sonarrWebhookExtraFields, renameSonarrInstance, saveSonarrSettings, sonarrInstanceIdSchema, sonarrInstanceNameSchema, sonarrSettingsSchema, sonarrStoredSettings, testSonarrConnection } from "../lib/sonarr";
import { bodyIdSchema } from "../requestIds";

export const sonarrWebhookPath = "/api/integrations/sonarr/:instanceId/webhook";

const instanceParams = z.object({ instanceId: sonarrInstanceIdSchema });
const nameBody = z.object({ name: sonarrInstanceNameSchema });

export function sonarrWebhookInstanceId(request: FastifyRequest): string {
  return instanceParams.parse(request.params).instanceId;
}

// Sonarr instances often share one host, so the limit is counted per instance as well as per address.
const webhookRateLimit = { max: 120, timeWindow: "1 minute", keyGenerator: (request: FastifyRequest) => `${clientBucket(request.ip)}\0sonarr\0${String((request.params as { instanceId?: unknown }).instanceId)}` };

export function registerSonarrRoutes(app: FastifyInstance, db: Db): void {
  const instanceId = (request: FastifyRequest) => instanceParams.parse(request.params).instanceId;
  app.get("/api/settings/sonarr", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return getSonarrOverview(db);
  });
  app.get("/api/settings/sonarr/copy-defaults", async () => getSonarrCopyDefaults(db));
  app.post("/api/settings/sonarr/instances", async (request) => {
    const state = await createSonarrInstance(db, nameBody.parse(request.body).name);
    await recordActionAudit(db, request, { action: "sonarr_instance.add", summary: "Added a Sonarr instance", targets: { instanceId: state.settings.id } });
    return state;
  });
  app.get("/api/settings/sonarr/instances/:instanceId", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return getSonarrState(db, instanceId(request));
  });
  app.put("/api/settings/sonarr/instances/:instanceId", async (request) => {
    const id = instanceId(request);
    const body = sonarrSettingsSchema.parse(request.body);
    const before = await sonarrStoredSettings(db, id);
    const state = await saveSonarrSettings(db, id, body);
    await recordFieldChanges(db, request, { action: "sonarr_instance.update", summary: "Changed Sonarr instance settings", targets: { instanceId: id }, fields: arrChangedFields(before, await sonarrStoredSettings(db, id)) });
    return state;
  });
  app.delete("/api/settings/sonarr/instances/:instanceId", async (request) => {
    const id = instanceId(request);
    const name = (await getSonarrOverview(db)).instances.find((instance) => instance.settings.id === id)?.settings.name;
    const overview = await removeSonarrInstance(db, id);
    await recordActionAudit(db, request, {
      action: "sonarr_instance.remove",
      summary: `Removed Sonarr instance${name ? ` "${name}"` : ""}`,
      targets: { instanceId: id, ...(name ? { name } : {}) }
    });
    return overview;
  });
  app.post("/api/settings/sonarr/instances/:instanceId/rename", async (request) => {
    const id = instanceId(request);
    const overview = await renameSonarrInstance(db, id, nameBody.parse(request.body).name);
    await recordFieldChanges(db, request, { action: "sonarr_instance.update", summary: "Changed Sonarr instance settings", targets: { instanceId: id }, fields: ["name"] });
    return overview;
  });
  app.post("/api/settings/sonarr/instances/:instanceId/test", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request) => testSonarrConnection(db, instanceId(request), sonarrSettingsSchema.parse(request.body)));
  app.post("/api/settings/sonarr/instances/:instanceId/refresh", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request) => refreshSonarr(db, instanceId(request)));
  app.post("/api/settings/sonarr/instances/:instanceId/reconcile", async (request) => {
    const input = z.object({ seriesIds: z.array(bodyIdSchema).min(1).max(1000), action: z.enum(["use_srtl", "import_tags"]) }).parse(request.body);
    return reconcileSonarrSeries(db, instanceId(request), [...new Set(input.seriesIds)], input.action);
  });
  app.post(sonarrWebhookPath, { bodyLimit: 262144, config: { rateLimit: webhookRateLimit } }, async (request, reply) => {
    const extra = sonarrWebhookExtraFields(request.body);
    if (extra.length) request.log.debug({ fields: extra }, "Sonarr webhook fields ignored");
    try {
      const result = await receiveSonarrWebhook(db, sonarrWebhookInstanceId(request), request.body);
      return reply.code(202).send(result);
    } catch (error) {
      // A rejected delivery only shows up in Sonarr otherwise. Field names and messages only; values can hold paths.
      if (error instanceof ZodError) request.log.warn({ issues: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })) }, "Sonarr webhook rejected");
      throw error;
    }
  });
}
