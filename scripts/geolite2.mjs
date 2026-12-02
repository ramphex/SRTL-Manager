#!/usr/bin/env node
// Packs and fetches the GeoLite2 City database that SRTL ships. Node built-ins only, so it runs in the publishing
// workflow without installing the project's dependencies, and in the image build before they exist.
//
//   node scripts/geolite2.mjs pack <GeoLite2-City.mmdb> <out dir> <edition YYYYMMDD>
//     Checks the database, compresses it with brotli and writes the three release assets.
//   node scripts/geolite2.mjs fetch <base URL> <out dir>
//     Downloads the assets from SRTL's `geolite2` release and checks them. A release that does not exist yet is
//     not an error: the directory is left without a database and the image still builds.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";

export const edition = "GeoLite2-City";
export const databaseAsset = `${edition}.mmdb.br`;
export const checksumAsset = `${databaseAsset}.sha256`;
export const infoAsset = `${edition}.json`;

const metadataMarker = Buffer.from([0xab, 0xcd, 0xef, ...Buffer.from("MaxMind.com")]);
const maxDatabaseBytes = 512 * 1024 * 1024;
const maxCompressedBytes = 256 * 1024 * 1024;
// Milliseconds between attempts; the tests shorten it.
const retryDelayMs = Number(process.env.SRTL_GEOLITE2_RETRY_DELAY_MS ?? 30_000);

// Reads one value of the MaxMind DB data format. Metadata never uses pointers, so they are refused.
function decode(buffer, start) {
  let offset = start;
  const control = buffer[offset++];
  if (control === undefined) throw new Error("The database metadata ends early.");
  let type = control >> 5;
  if (type === 0) {
    const extended = buffer[offset++];
    if (extended === undefined) throw new Error("The database metadata ends early.");
    type = 7 + extended;
  }
  if (type === 1) throw new Error("The database metadata uses a pointer.");
  let size = control & 0x1f;
  if (size === 29) size = 29 + buffer[offset++];
  else if (size === 30) { size = 285 + buffer.readUInt16BE(offset); offset += 2; }
  else if (size === 31) { size = 65_821 + buffer.readUIntBE(offset, 3); offset += 3; }
  const end = offset + size;
  switch (type) {
    case 2: return { value: buffer.toString("utf8", offset, end), next: end };
    case 3: return { value: buffer.readDoubleBE(offset), next: offset + 8 };
    case 4: return { value: buffer.subarray(offset, end), next: end };
    case 5: case 6: case 9: case 10: {
      let value = 0n;
      for (let index = offset; index < end; index += 1) value = (value << 8n) | BigInt(buffer[index]);
      return { value: value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value, next: end };
    }
    case 7: {
      const map = {};
      let next = offset;
      for (let index = 0; index < size; index += 1) {
        const key = decode(buffer, next);
        const item = decode(buffer, key.next);
        map[String(key.value)] = item.value;
        next = item.next;
      }
      return { value: map, next };
    }
    case 8: return { value: size ? buffer.readIntBE(offset, size) : 0, next: end };
    case 11: {
      const list = [];
      let next = offset;
      for (let index = 0; index < size; index += 1) {
        const item = decode(buffer, next);
        list.push(item.value);
        next = item.next;
      }
      return { value: list, next };
    }
    case 14: return { value: size !== 0, next: offset };
    case 15: return { value: buffer.readFloatBE(offset), next: offset + 4 };
    default: throw new Error(`The database metadata has an unknown field type ${type}.`);
  }
}

// The metadata map at the end of an mmdb file, checked to be a GeoLite2 City database.
export function readMetadata(database) {
  const searchFrom = Math.max(0, database.length - 128 * 1024);
  const marker = database.lastIndexOf(metadataMarker);
  if (marker < searchFrom) throw new Error("This is not a MaxMind database: it has no metadata section.");
  const metadata = decode(database, marker + metadataMarker.length).value;
  if (!metadata || typeof metadata !== "object") throw new Error("The database metadata is not a map.");
  const { database_type: type, build_epoch: buildEpoch, node_count: nodeCount, record_size: recordSize, ip_version: ipVersion } = metadata;
  if (typeof type !== "string" || !/City/i.test(type)) throw new Error(`Expected a City database, found ${String(type).slice(0, 60)}.`);
  if (!Number.isSafeInteger(buildEpoch) || buildEpoch <= 0) throw new Error("The database has no build date.");
  if (!Number.isSafeInteger(nodeCount) || ![24, 28, 32].includes(recordSize) || ![4, 6].includes(ipVersion)) throw new Error("The database metadata is not valid.");
  if ((nodeCount * recordSize) / 4 + 16 > marker) throw new Error("The database is shorter than its search tree.");
  return { type, buildEpoch, nodeCount, recordSize, ipVersion };
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function decompress(compressed) {
  return brotliDecompressSync(compressed, { maxOutputLength: maxDatabaseBytes });
}

export async function pack(databaseFile, outDir, editionDate) {
  if (!/^\d{8}$/.test(editionDate ?? "")) throw new Error("Give MaxMind's edition date as YYYYMMDD.");
  const database = await fs.readFile(databaseFile);
  const metadata = readMetadata(database);
  const started = Date.now();
  // Quality 11 with a 16 MiB window: the smallest file Node's own zlib can unpack.
  const compressed = brotliCompressSync(database, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
      [constants.BROTLI_PARAM_LGWIN]: constants.BROTLI_MAX_WINDOW_BITS,
      [constants.BROTLI_PARAM_SIZE_HINT]: database.length
    }
  });
  if (!decompress(compressed).equals(database)) throw new Error("The compressed database does not unpack to the original.");
  const digest = sha256(compressed);
  const info = {
    edition,
    date: `${editionDate.slice(0, 4)}-${editionDate.slice(4, 6)}-${editionDate.slice(6, 8)}`,
    buildEpoch: metadata.buildEpoch,
    builtAt: new Date(metadata.buildEpoch * 1000).toISOString(),
    file: databaseAsset,
    compression: "br",
    sha256: digest,
    size: compressed.length,
    databaseSha256: sha256(database),
    databaseSize: database.length
  };
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, databaseAsset), compressed);
  await fs.writeFile(path.join(outDir, checksumAsset), `${digest}  ${databaseAsset}\n`);
  await fs.writeFile(path.join(outDir, infoAsset), `${JSON.stringify(info, null, 2)}\n`);
  console.log(`Packed ${edition} ${info.date} (built ${info.builtAt}): ${database.length} bytes -> ${compressed.length} bytes in ${Math.round((Date.now() - started) / 1000)} s.`);
  return info;
}

class MissingAsset extends Error {}

async function download(url, limit) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, { redirect: "follow", headers: { "user-agent": "SRTL-Manager-build" }, signal: AbortSignal.timeout(120_000) });
      if (response.status === 404) throw new MissingAsset(`${url} does not exist.`);
      if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}.`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > limit) throw new Error(`${url} is far larger than expected.`);
      return bytes;
    } catch (error) {
      if (error instanceof MissingAsset) throw error;
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, (attempt * retryDelayMs) / 6));
    }
  }
  throw lastError;
}

// Checks the three assets against each other and the database inside. Throws on any disagreement.
export function verify(info, checksumText, compressed) {
  const listed = /^([0-9a-f]{64})\b/i.exec(checksumText.trim())?.[1]?.toLowerCase();
  if (!listed) throw new Error(`${checksumAsset} could not be read.`);
  const actual = sha256(compressed);
  if (actual !== listed || info.sha256 !== listed) throw new Error(`${databaseAsset} does not match its sha256.`);
  const metadata = readMetadata(decompress(compressed));
  if (metadata.buildEpoch !== info.buildEpoch) throw new Error(`${infoAsset} names a different build than the database.`);
  return metadata;
}

export async function fetchRelease(baseUrl, outDir) {
  const base = baseUrl.replace(/\/+$/, "");
  await fs.mkdir(outDir, { recursive: true });
  // The assets are replaced one after another when MaxMind publishes, and each is briefly missing while it is
  // replaced, so a mismatch or a missing file is tried again before anything is decided. Only a description that
  // stays missing means nothing is published; a database that stays missing or wrong fails the build.
  const attempts = 3;
  for (let attempt = 1; ; attempt += 1) {
    let stage = "info";
    try {
      const info = JSON.parse((await download(`${base}/${infoAsset}`, 64 * 1024)).toString("utf8"));
      stage = "database";
      const checksumText = (await download(`${base}/${checksumAsset}`, 4096)).toString("utf8");
      const compressed = await download(`${base}/${databaseAsset}`, maxCompressedBytes);
      verify(info, checksumText, compressed);
      await fs.writeFile(path.join(outDir, databaseAsset), compressed);
      await fs.writeFile(path.join(outDir, infoAsset), `${JSON.stringify(info, null, 2)}\n`);
      console.log(`Bundled ${edition} ${info.date} (built ${info.builtAt}), ${compressed.length} bytes.`);
      return info;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= attempts) {
        if (error instanceof MissingAsset && stage === "info") {
          console.log(`No GeoLite2 City database is published yet (${message}) The image is built without one; SRTL downloads it at runtime.`);
          return null;
        }
        throw error;
      }
      console.log(`GeoLite2 City download attempt ${attempt} failed: ${message} Trying again.`);
      // A missing release is the usual case before the first publication, so it is not waited on for long.
      await new Promise((resolve) => setTimeout(resolve, error instanceof MissingAsset && stage === "info" ? retryDelayMs / 6 : retryDelayMs));
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "pack" && rest.length === 3) {
    await pack(rest[0], rest[1], rest[2]);
  } else if (command === "fetch" && rest.length === 2) {
    await fetchRelease(rest[0], rest[1]);
  } else {
    console.error("Usage: geolite2.mjs pack <mmdb> <out dir> <YYYYMMDD> | fetch <base URL> <out dir>");
    process.exit(2);
  }
}
