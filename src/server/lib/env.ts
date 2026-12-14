import fs from "node:fs";

export interface EnvSettings {
  SYMLINK_DIR?: string;
  SRTL_LOCATION_1_PATH?: string;
  SRTL_LOCATION_2_PATH?: string;
  SRTL_EXTRA_SYMLINK_DIRS?: string;
  SRTL_DATA_DIR?: string;
  SRTL_BACKUP_DIR?: string;
  SRTL_PG_BIN_DIR?: string;
  SRTL_GEOIP_DIR?: string;
  SRTL_DATABASE_URL?: string;
  SRTL_POSTGRES_HOST?: string;
  SRTL_POSTGRES_PORT?: string;
  SRTL_POSTGRES_DB?: string;
  SRTL_POSTGRES_USER?: string;
  SRTL_POSTGRES_PASSWORD?: string;
  SRTL_HOST?: string;
  SRTL_PORT?: string;
  SRTL_WEB_PORT?: string;
  SRTL_WORKER_COUNT?: string;
  SRTL_MAX_RUNNING_JOBS?: string;
  SRTL_MAX_RUNNING_SCANS?: string;
  SRTL_MAX_RUNNING_AUDITS?: string;
  SRTL_MAX_RUNNING_COPIES?: string;
  SRTL_COPY_FILE_CONCURRENCY?: string;
  SRTL_MAX_ACTIVE_COPY_FILES?: string;
  SRTL_JOB_HISTORY_RETENTION_DAYS?: string;
  SRTL_ALLOWED_ORIGINS?: string;
  SRTL_PUBLIC_ORIGIN?: string;
  SRTL_COOKIE_SECURE?: string;
  SRTL_ANONYMOUS_REQUESTS_PER_MINUTE?: string;
  SRTL_SESSION_IDLE_HOURS?: string;
  SRTL_SESSION_MAX_AGE_DAYS?: string;
  SRTL_SETUP_TOKEN?: string;
  SRTL_API_DOCS?: string;
  SRTL_AUTO_MIGRATE?: string;
  SRTL_TRUST_PROXY?: string;
  SRTL_WEB_ROOT?: string;
  SRTL_SECRET_KEY?: string;
  SRTL_SECRET_KEY_FILE?: string;
  SRTL_DISCARD_UNREADABLE_CREDENTIALS?: string;
  SRTL_OUTBOUND_ALLOW_CIDRS?: string;
  SRTL_STACKS?: string;
  SRTL_INVITES?: string;
  SRTL_JOIN_ORIGIN?: string;
  SRTL_STACK_HELPER_SOCKET?: string;
  SRTL_STACK_HELPER_SECRET_FILE?: string;
  SRTL_REQUIRED_MOUNTS?: string;
}

const supportedKeys = [
  "SYMLINK_DIR",
  "SRTL_LOCATION_1_PATH",
  "SRTL_LOCATION_2_PATH",
  "SRTL_EXTRA_SYMLINK_DIRS",
  "SRTL_DATA_DIR",
  "SRTL_BACKUP_DIR",
  "SRTL_PG_BIN_DIR",
  "SRTL_GEOIP_DIR",
  "SRTL_DATABASE_URL",
  "SRTL_POSTGRES_HOST",
  "SRTL_POSTGRES_PORT",
  "SRTL_POSTGRES_DB",
  "SRTL_POSTGRES_USER",
  "SRTL_POSTGRES_PASSWORD",
  "SRTL_HOST",
  "SRTL_PORT",
  "SRTL_WEB_PORT",
  "SRTL_WORKER_COUNT",
  "SRTL_MAX_RUNNING_JOBS",
  "SRTL_MAX_RUNNING_SCANS",
  "SRTL_MAX_RUNNING_AUDITS",
  "SRTL_MAX_RUNNING_COPIES",
  "SRTL_COPY_FILE_CONCURRENCY",
  "SRTL_MAX_ACTIVE_COPY_FILES",
  "SRTL_JOB_HISTORY_RETENTION_DAYS",
  "SRTL_ALLOWED_ORIGINS",
  "SRTL_PUBLIC_ORIGIN",
  "SRTL_COOKIE_SECURE",
  "SRTL_ANONYMOUS_REQUESTS_PER_MINUTE",
  "SRTL_SESSION_IDLE_HOURS",
  "SRTL_SESSION_MAX_AGE_DAYS",
  "SRTL_SETUP_TOKEN",
  "SRTL_API_DOCS",
  "SRTL_AUTO_MIGRATE",
  "SRTL_TRUST_PROXY",
  "SRTL_WEB_ROOT",
  "SRTL_SECRET_KEY",
  "SRTL_SECRET_KEY_FILE",
  "SRTL_DISCARD_UNREADABLE_CREDENTIALS",
  "SRTL_OUTBOUND_ALLOW_CIDRS",
  "SRTL_STACKS",
  "SRTL_INVITES",
  "SRTL_JOIN_ORIGIN",
  "SRTL_STACK_HELPER_SOCKET",
  "SRTL_STACK_HELPER_SECRET_FILE",
  "SRTL_REQUIRED_MOUNTS"
] as const;

export function parseEnvFile(content: string): EnvSettings {
  const values: EnvSettings = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1] as keyof EnvSettings;
    if (!supportedKeys.includes(key)) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

export function readEnvFile(filePath: string): EnvSettings {
  if (!fs.existsSync(filePath)) return {};
  return parseEnvFile(fs.readFileSync(filePath, "utf8"));
}

export function readProcessEnvSettings(env: NodeJS.ProcessEnv = process.env): EnvSettings {
  const values: EnvSettings = {};
  for (const key of supportedKeys) {
    const value = env[key];
    if (value) values[key] = value;
  }
  return values;
}

export function mergeEnvSettings(...sources: EnvSettings[]): EnvSettings {
  return Object.assign({}, ...sources);
}
