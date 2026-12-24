import { z } from "zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { getJsonSetting, getSectionSettings, setSetting, type Db } from "../db/database";
import { userPreferencesKey } from "../accounts";
import { changedFields, recordFieldChanges } from "../lib/actionAudit";
import { isRestrictedRequest } from "../lib/restrictedView";
import { parseSectionSettings, persistSectionSettings } from "../lib/sectionSettings";
import { withQueueConfigurationGuard } from "../jobs/resourceMutationGuard";
import {
  getStorageLocationsSettings,
  persistStorageLocationNames,
  storageLocationNamesUpdateSchema
} from "../lib/storageLocations";
import {
  defaultAuditJobBehaviorSettings,
  defaultCleanupSettings,
  defaultCopyJobBehaviorSettings,
  defaultScanJobBehaviorSettings,
  maxPurgeRecheckSeconds,
  maxPurgeSettleSeconds,
  maxRollingAuditWindowHours,
  normalizeAdvancedSettings
} from "../../shared/advancedSettings";
import type {
  AdvancedSettings,
  AuditSettings,
  PathsSettings,
  ScanOptions,
  SectionSettings,
  StorageLocationNamesUpdate,
  StorageLocationsSettings,
  UserPreferences
} from "../../shared/types";

const scanSettingsSchema = z.object({
  scanSymlinks: z.boolean().default(true),
  scanLocal: z.boolean().default(false),
  scanRemote: z.boolean().default(false),
  symlinkSections: z.array(z.string().trim().min(1).max(200)).optional(),
  localSections: z.array(z.string().trim().min(1).max(200)).optional(),
  sections: z.array(z.string().trim().min(1).max(200)).optional()
});

const auditSettingsSchema = z.object({
  sections: z.array(z.string().trim().min(1).max(200)).optional(),
  targets: z.array(z.enum(["local", "remote"])).optional()
});

const advancedSettingsSchema = z.object({
  scan: z
    .object({
      symlinkFolderScheduling: z.enum(["single_job", "per_folder"]).default("single_job"),
      includeRemoteWithSymlinkScans: z.boolean().default(true),
      scheduledInventory: z
        .object({
          enabled: z.boolean().default(true),
          hour: z.number().int().min(0).max(23).default(5)
        })
        .default(defaultScanJobBehaviorSettings.scheduledInventory),
      checkFileHeaders: z.boolean().default(true)
    })
    .default(defaultScanJobBehaviorSettings),
  copy: z
    .object({
      profile: z.enum(["off", "fast", "balanced", "deep", "custom"]).default("balanced"),
      byteCompare: z.boolean().default(true),
      mediaValidation: z.enum(["off", "fast", "deep"]).default("fast")
    })
    .default(defaultCopyJobBehaviorSettings)
    .refine((copy) => copy.profile !== "custom" || copy.byteCompare || copy.mediaValidation !== "off", {
      message: "Custom copy verification must keep byte compare or media validation enabled"
    }),
  audit: z
    .object({
      defaultMode: z.enum(["fast", "deep"]).default("fast"),
      byteCompareWhenSourceKnown: z.boolean().default(false),
      rolling: z
        .object({
          enabled: z.boolean().default(false),
          startHour: z.number().int().min(0).max(23).default(defaultAuditJobBehaviorSettings.rolling.startHour),
          windowHours: z.number().int().min(1).max(maxRollingAuditWindowHours).default(defaultAuditJobBehaviorSettings.rolling.windowHours)
        })
        .default(defaultAuditJobBehaviorSettings.rolling)
    })
    .default(defaultAuditJobBehaviorSettings),
  cleanup: z
    .object({
      holdDays: z.number().int().min(1).max(90).default(7),
      deleteRemoteSourceAfterCopy: z.boolean().default(false),
      reRequestsPerMinute: z.number().int().min(1).max(60).default(6),
      purgeRecheckSeconds: z.number().int().min(0).max(maxPurgeRecheckSeconds).default(defaultCleanupSettings.purgeRecheckSeconds),
      purgeSettleSeconds: z.number().int().min(0).max(maxPurgeSettleSeconds).default(defaultCleanupSettings.purgeSettleSeconds)
    })
    .default(defaultCleanupSettings)
});

const userPreferencesSchema = z.object({
  timeFormat: z.enum(["12h", "24h"]).default("12h"),
  autoOpenTaskStatus: z.boolean().default(false),
  recentJobsCompletedWindowMinutes: z.union([z.literal(15), z.literal(60), z.literal(360), z.literal(1440), z.literal(10080)]).default(1440),
  nowPlayingHiddenServers: z.array(z.string().min(1).max(200)).max(100).default([]).transform((ids) => [...new Set(ids)])
});

function normalizeSettingsSections(selectedSections: string[] | undefined, configuredSections: string[]): string[] {
  const configured = new Set(configuredSections);
  const requestedSections = selectedSections ?? configuredSections;
  return [...new Set(requestedSections)].filter((section) => configured.has(section));
}

function normalizeScanSettings(value: unknown, configuredSections: string[]): ScanOptions {
  const parsed = scanSettingsSchema.safeParse(value ?? {});
  const settings = parsed.success ? parsed.data : scanSettingsSchema.parse({});
  const legacySections = settings.sections ? normalizeSettingsSections(settings.sections, configuredSections) : undefined;
  return {
    scanSymlinks: settings.scanSymlinks,
    scanLocal: settings.scanLocal,
    scanRemote: settings.scanRemote,
    symlinkSections: normalizeSettingsSections(settings.symlinkSections ?? legacySections, configuredSections),
    localSections: normalizeSettingsSections(settings.localSections ?? legacySections, configuredSections)
  };
}

function normalizeAuditSettings(value: unknown, configuredSections: string[]): AuditSettings {
  const parsed = auditSettingsSchema.safeParse(value ?? {});
  const settings = parsed.success ? parsed.data : auditSettingsSchema.parse({});
  // The dashboard audit covers whole folders, so it is local only: a library-wide remote audit is refused.
  const targets = [...new Set(settings.targets ?? ["local"])].filter((target): target is AuditSettings["targets"][number] => target === "local");
  return {
    sections: normalizeSettingsSections(settings.sections, configuredSections),
    targets
  };
}

function normalizeUserPreferences(value: unknown): UserPreferences {
  const parsed = userPreferencesSchema.safeParse(value ?? {});
  return parsed.success ? parsed.data : userPreferencesSchema.parse({});
}

export function registerSettingsRoutes(app: FastifyInstance, db: Db): void {
  const recordChange = (request: FastifyRequest, page: string, fields: string[]) =>
    recordFieldChanges(db, request, { action: "settings.update", summary: `Changed ${page} settings`, targets: { page }, fields });

  app.get("/api/settings/paths", async () => getJsonSetting<PathsSettings>(db, "paths", { symlinkDir: "", localDir: "", remoteDir: "" }));

  app.get("/api/settings/storage-locations", async (request) => {
    const settings = await getStorageLocationsSettings(db);
    return isRestrictedRequest(request) ? { locations: settings.locations.map((location) => ({ ...location, path: "" })) } : settings;
  });

  app.put("/api/settings/storage-locations", async (request) => {
    const body: StorageLocationNamesUpdate = storageLocationNamesUpdateSchema.parse(request.body ?? {});
    const nameOf = (settings: StorageLocationsSettings) => Object.fromEntries(settings.locations.map((location) => [`${location.key}.displayName`, location.displayName]));
    const before = await getStorageLocationsSettings(db);
    await persistStorageLocationNames(db, body);
    const after = await getStorageLocationsSettings(db);
    await recordChange(request, "storage location", changedFields(nameOf(before), nameOf(after)));
    return after;
  });

  app.get("/api/settings/sections", async () => getSectionSettings(db));

  app.put("/api/settings/sections", async (request) => {
    const body: SectionSettings = parseSectionSettings(request.body);
    const before = await getSectionSettings(db);
    await withQueueConfigurationGuard(db, async (transaction) => persistSectionSettings(transaction, body));
    await recordChange(request, "folder", changedFields(before, body));
    return body;
  });

  app.get("/api/settings/scan", async () => {
    const configuredSections = (await getSectionSettings(db)).sections;
    return normalizeScanSettings(await getJsonSetting<unknown>(db, "scanSettings", {}), configuredSections);
  });

  app.put("/api/settings/scan", async (request) => {
    const configuredSections = (await getSectionSettings(db)).sections;
    const body = normalizeScanSettings(scanSettingsSchema.parse(request.body ?? {}), configuredSections);
    const before = normalizeScanSettings(await getJsonSetting<unknown>(db, "scanSettings", {}), configuredSections);
    await setSetting(db, "scanSettings", body);
    await recordChange(request, "scan", changedFields(before, body));
    return body;
  });

  app.get("/api/settings/audit", async () => {
    const configuredSections = (await getSectionSettings(db)).sections;
    return normalizeAuditSettings(await getJsonSetting<unknown>(db, "auditSettings", {}), configuredSections);
  });

  app.put("/api/settings/audit", async (request) => {
    const configuredSections = (await getSectionSettings(db)).sections;
    const body = normalizeAuditSettings(auditSettingsSchema.parse(request.body ?? {}), configuredSections);
    const before = normalizeAuditSettings(await getJsonSetting<unknown>(db, "auditSettings", {}), configuredSections);
    await setSetting(db, "auditSettings", body);
    await recordChange(request, "audit", changedFields(before, body));
    return body;
  });

  app.get("/api/settings/advanced", async () => normalizeAdvancedSettings(await getJsonSetting<unknown>(db, "advancedSettings", {})));

  app.put("/api/settings/advanced", async (request) => {
    const body: AdvancedSettings = normalizeAdvancedSettings(advancedSettingsSchema.parse(request.body ?? {}));
    const before = normalizeAdvancedSettings(await getJsonSetting<unknown>(db, "advancedSettings", {}));
    await setSetting(db, "advancedSettings", body);
    await recordChange(request, "advanced", changedFields(before, body, Object.keys(body)));
    return body;
  });

  app.get("/api/settings/user-preferences", async (request) => {
    const fallback = await getJsonSetting<unknown>(db, "userPreferences", {});
    return normalizeUserPreferences(await getJsonSetting<unknown>(db, userPreferencesKey(request.adminSession?.userId ?? 0), fallback));
  });

  app.put("/api/settings/user-preferences", async (request) => {
    const body = normalizeUserPreferences(userPreferencesSchema.parse(request.body ?? {}));
    await setSetting(db, userPreferencesKey(request.adminSession?.userId ?? 0), body);
    return body;
  });

}
