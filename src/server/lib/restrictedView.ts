import { isIPv6 } from "node:net";
import type { FastifyRequest } from "fastify";
import type { Db } from "../db/database";
import { getJsonSetting } from "../db/database";
import { backupSettingsKey } from "./backups";
import { roleHasPermission } from "../../shared/permissions";
import type { BackupSettings } from "../../shared/backups";
import type { JobEventPage, JobEventRecord, JobRecord, JobType, PathsSettings } from "../../shared/types";

/**
 * What an account without `settings.manage` is allowed to read. Routes that
 * exist for settings are refused outright by the route table; this covers
 * everything else such a person can open, so a path root, IP address, viewer
 * location, connection address or credential cannot reach them through a job log, an error message or a new field somebody
 * adds later. Every response to them passes through `scrubValue`.
 */

export interface SensitiveRoot {
  path: string;
  label: string;
}

export interface RestrictedViewRuntime {
  paths: PathsSettings;
  backupDir: string;
  dataDir: string;
}

const sensitiveKey = /password|passwd|passphrase|secret|token|api[-_]?key|authorization|credential|cookie|private[-_]?key/i;
// Where someone is. Whole names only, so `capacity`, `geometry` and a storage `locationName` stay; `network.location` is only LAN or WAN.
const locationWord = /^(?:geo|geoip|geolocation|city|region|country|country_?code|subdivisions?|latitude|longitude|lat|lon|lng|long|coordinates|coords|isp|asn|postal(?:_?code)?|zip(?:_?code)?|time_?zone|continent)$/i;
const locationPart = /^[gG]eo[A-Z_]|[a-z0-9](?:City|Region|Country|CountryCode|Latitude|Longitude|Coordinates|Isp|Geo)$|_(?:city|region|country|country_code|latitude|longitude|coordinates|isp|geo)$/;
const pathKey = /(path|dir|directory|root)$/i;
// Case matters: `socketIp` and `client_ip` are addresses, `skip` and `zip` are not.
const addressKey = /(?:^ips?|[a-z0-9]Ips?|_ips?|[A-Za-z0-9]IPs?|[aA]ddress(?:es)?)$/;
// What follows `scheme://` in a URL, and a bracketed IPv6 address with a port. Both are read once from where they start.
const urlRest = /[^\s"'<>]+/y;
const bracketedHostPort = /\[[0-9a-f:]+\]:\d{2,5}\b/iy;
// `>` is left out of what may come before a path, so that `<remote>/Movies` stays as it is.
// Each is checked with isIPv6, so clock times, MAC addresses and `std::string` stay as they are.
const ipv6Candidate = /(?<![\w.%])[0-9a-f]*:[0-9a-f:.]*(?:%[\w.-]+)?/gi;
// Not part of a longer dotted name, so `Movie.1.2.3.4.mkv` and `DDP5.1.2.0` stay as they are.
const ipv4Pattern = /(?<![A-Za-z0-9.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![A-Za-z0-9]|\.[A-Za-z0-9])/g;
const absolutePathPattern = /(^|[\s"'`(=,:{[])(\/(?!api\/(?!\.\.))[^\s"'`<>,;:)\]]+(?:\/[^\s"'`<>,;:)\]]+)+)/g;

const isDigit = (code: number) => code >= 48 && code <= 57;
const isLetter = (code: number) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
const isWordChar = (code: number) => isDigit(code) || isLetter(code) || code === 95;
const isHostChar = (code: number) => isDigit(code) || isLetter(code) || code === 45 || code === 46;
const isSchemeChar = (code: number) => isHostChar(code) || code === 43;

// A regular expression's \b: a word character on one side only.
function wordBoundary(text: string, at: number): boolean {
  return isWordChar(text.charCodeAt(at)) !== (at > 0 && isWordChar(text.charCodeAt(at - 1)));
}

function runEnd(text: string, from: number, inRun: (code: number) => boolean): number {
  let end = from;
  while (end < text.length && inRun(text.charCodeAt(end))) end += 1;
  return end;
}

/*
 * URLs (`scheme://…`) and `host:port` addresses are found by reading each run of name characters once. Written as
 * the regular expressions they replace, /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi and
 * /(?:\b\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\]|\blocalhost|\b[a-z0-9-]+(?:\.[a-z0-9-]+)+):\d{2,5}\b/gi, a long dotted name
 * with no `://` or port after it was read again from every word in it, which took seconds. Both find exactly what
 * those expressions found: the earliest start wins, and the search goes on after the end of each match.
 */
function replaceUrls(text: string): string {
  let result = "";
  let copied = 0;
  let schemeEnd = 0;
  for (let at = 0; at < text.length; at += 1) {
    if (!isLetter(text.charCodeAt(at)) || !wordBoundary(text, at)) continue;
    // Every start in a run of scheme characters shares the run's end, so a run without `://` after it is skipped whole.
    if (at >= schemeEnd) schemeEnd = runEnd(text, at, isSchemeChar);
    urlRest.lastIndex = schemeEnd + 3;
    if (!text.startsWith("://", schemeEnd) || !urlRest.test(text)) {
      at = schemeEnd - 1;
      continue;
    }
    result += `${text.slice(copied, at)}<address>`;
    copied = urlRest.lastIndex;
    at = copied - 1;
  }
  return copied ? result + text.slice(copied) : text;
}

// The end of `:port` (2 to 5 digits, then no word character) at `colon`, or -1.
function portEnd(text: string, colon: number): number {
  if (text.charCodeAt(colon) !== 58) return -1;
  let end = colon + 1;
  while (end < text.length && end <= colon + 6 && isDigit(text.charCodeAt(end))) end += 1;
  const digits = end - colon - 1;
  return digits >= 2 && digits <= 5 && !(end < text.length && isWordChar(text.charCodeAt(end))) ? end : -1;
}

// IPv4 addresses, bracketed IPv6 addresses, `localhost` and dotted names, each followed by a port.
function replaceHostPorts(text: string): string {
  let result = "";
  let copied = 0;
  // The run of name characters from where it was last read: its end, the port after it, its last dot, the first
  // place after its last `..`, and whether it ends with a dot.
  let end = 0;
  let port = -1;
  let lastDot = -1;
  let afterDoubleDot = 0;
  let endsWithDot = false;
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    let matchEnd = -1;
    if (code === 91) {
      bracketedHostPort.lastIndex = at;
      if (bracketedHostPort.test(text)) matchEnd = bracketedHostPort.lastIndex;
    } else if (isHostChar(code)) {
      if (at >= end) {
        lastDot = -1;
        afterDoubleDot = at;
        for (end = at; end < text.length && isHostChar(text.charCodeAt(end)); end += 1) {
          if (text.charCodeAt(end) !== 46) continue;
          if (lastDot >= 0 && lastDot === end - 1) afterDoubleDot = end + 1;
          lastDot = end;
        }
        port = portEnd(text, end);
        endsWithDot = lastDot >= 0 && lastDot === end - 1;
      }
      if (port >= 0 && code !== 46 && wordBoundary(text, at)) {
        // Dot-separated labels from here to the port; IPv4 addresses are among them.
        if (!endsWithDot && at >= afterDoubleDot && lastDot > at) matchEnd = port;
        else if (end - at === 9 && text.slice(at, end).toLowerCase() === "localhost") matchEnd = port;
      }
    }
    if (matchEnd < 0) continue;
    result += `${text.slice(copied, at)}<address>`;
    copied = matchEnd;
    at = matchEnd - 1;
    end = 0;
  }
  return copied ? result + text.slice(copied) : text;
}

function baseName(value: string): string {
  return value.split(/[?#]/, 1)[0]!.replace(/\/+$/, "").split("/").pop() ?? "";
}

function replaceRoot(text: string, root: SensitiveRoot): string {
  let result = "";
  let cursor = 0;
  for (let at = text.indexOf(root.path); at !== -1; at = text.indexOf(root.path, cursor)) {
    const end = at + root.path.length;
    const next = text[end];
    // Only a whole path: `/mnt/media` must not match inside `/mnt/media2`.
    const whole = next === undefined || !/[\w.-]/.test(next);
    result += text.slice(cursor, at) + (whole ? root.label : root.path);
    cursor = end;
  }
  return result + text.slice(cursor);
}

function replaceIpv6(text: string): string {
  return text.replace(ipv6Candidate, (found) => {
    const address = found.split("%", 1)[0]!;
    if (isIPv6(address)) return "<address>";
    // Punctuation after the address, as in `refused by fe80::1: timed out`.
    const trailing = /[:.]+$/.exec(found)?.[0] ?? "";
    return trailing && isIPv6(found.slice(0, -trailing.length)) ? `<address>${trailing}` : found;
  });
}

function replaceIpAddresses(text: string): string {
  return replaceIpv6(text).replace(ipv4Pattern, "<address>");
}

/** Removes IP addresses from a response that holds nothing else about this instance. */
export function scrubIpAddresses(value: unknown): unknown {
  if (typeof value === "string") return replaceIpAddresses(value);
  if (Array.isArray(value)) return value.map(scrubIpAddresses);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, scrubIpAddresses(entry)]));
  return value;
}

/** Removes configured roots, addresses and any other absolute path from text, keeping the library part people need to read. */
export function scrubText(text: string, roots: readonly SensitiveRoot[]): string {
  if (!text.includes("/") && !text.includes(":") && !text.includes(".")) return text;
  let result = text;
  for (const root of roots) result = replaceRoot(result, root);
  return replaceIpAddresses(replaceHostPorts(replaceUrls(result)))
    .replace(absolutePathPattern, (_match, before: string, found: string) => `${before}…/${baseName(found)}`);
}

const publishedFields = new WeakMap<object, ReadonlySet<string>>();

/**
 * Marks fields of a response that SRTL shows to anyone, signed in or not, such as the address of an invite link. A
 * restricted account gets them as they are: altered, the link it copies would not work. The mark is on this one
 * object, so a field of the same name anywhere else is still scrubbed.
 */
export function withPublishedFields<T extends object>(value: T, fields: ReadonlyArray<keyof T & string>): T {
  publishedFields.set(value, new Set(fields));
  return value;
}

export function scrubValue(value: unknown, roots: readonly SensitiveRoot[], key = ""): unknown {
  if (typeof value === "string") {
    // A field that exists to hold an address, whatever its value looks like.
    if (addressKey.test(key)) return null;
    // A field that holds nothing but a path outside the known roots, where spaces cannot end the match early.
    if (pathKey.test(key) && value.startsWith("/") && !roots.some((root) => value === root.path || value.startsWith(`${root.path}/`))) return `…/${baseName(value)}`;
    return scrubText(value, roots);
  }
  if (Array.isArray(value)) return value.map((entry) => scrubValue(entry, roots, key));
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    const published = publishedFields.get(value);
    for (const [entryKey, entry] of Object.entries(value)) {
      if (published?.has(entryKey)) {
        output[entryKey] = entry;
        continue;
      }
      // A flag such as `mustChangePassword` or `geoLookup` says nothing secret.
      if (typeof entry === "boolean" || !(sensitiveKey.test(entryKey) || locationWord.test(entryKey) || locationPart.test(entryKey))) output[scrubText(entryKey, roots)] = scrubValue(entry, roots, entryKey);
    }
    return output;
  }
  return value;
}

export async function loadSensitiveRoots(db: Db, runtime: RestrictedViewRuntime): Promise<SensitiveRoot[]> {
  const [paths, backups] = await Promise.all([
    getJsonSetting<Partial<PathsSettings>>(db, "paths", {}),
    getJsonSetting<Partial<BackupSettings>>(db, backupSettingsKey, {})
  ]);
  const candidates: Array<[string | null | undefined, string]> = [
    [paths.symlinkDir, "<symlinks>"],
    [paths.localDir, "<local>"],
    [paths.remoteDir, "<remote>"],
    [runtime.paths.symlinkDir, "<symlinks>"],
    [runtime.paths.localDir, "<local>"],
    [runtime.paths.remoteDir, "<remote>"],
    [backups.location, "<backups>"],
    [runtime.backupDir, "<backups>"],
    [runtime.dataDir, "<data>"]
  ];
  const roots = new Map<string, string>();
  for (const [root, label] of candidates) {
    const trimmed = root?.replace(/(?<=.)\/+$/, "");
    if (trimmed && trimmed !== "/" && !roots.has(trimmed)) roots.set(trimmed, label);
  }
  // Longest first, so a root nested in another is replaced as itself.
  return [...roots].map(([path, label]) => ({ path, label })).sort((left, right) => right.path.length - left.path.length);
}

/** True when this request's account may not receive path, connection or backup details. */
export function isRestrictedRequest(request: FastifyRequest): boolean {
  const session = request.adminSession;
  return session !== null && !roleHasPermission(session.role, "settings.manage");
}

// Their logs are about backup folders, path moves and media server connections, which have nothing else to show.
const settingsJobTypes: ReadonlySet<JobType> = new Set(["backup", "path_migration", "watch_sync"]);

/** Job types whose options and titles a restricted account may not see, so its job search must not match them either. */
export const detailHiddenJobTypes: readonly JobType[] = [...settingsJobTypes];

export function jobDetailsHidden(type: JobType): boolean {
  return settingsJobTypes.has(type);
}

/** Keeps a settings job's type, status and times, which are all a restricted account needs to see that it ran. */
export function restrictedJob<T extends Pick<JobRecord, "type" | "options" | "progress" | "lockedBy">>(job: T): T {
  // A worker's name can be its host's name.
  const shown = { ...job, lockedBy: null };
  return jobDetailsHidden(job.type) ? { ...shown, options: {}, progress: {}, selection: undefined } : shown;
}

export const emptyEventPage: JobEventPage = { events: [] as JobEventRecord[], total: 0, hasOlder: false };

export const emptyPaths: PathsSettings = { symlinkDir: "", localDir: "", remoteDir: "" };
