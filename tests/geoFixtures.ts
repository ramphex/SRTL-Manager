// A tiny MaxMind DB (mmdb) writer, compressed copies like the ones SRTL ships, and a fake `geolite2` GitHub release
// for the location database tests. Only documentation address ranges (RFC 5737 and RFC 3849) appear in the fixtures.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { brotliCompressSync } from "node:zlib";

type MmdbValue = string | number | boolean | MmdbValue[] | { [key: string]: MmdbValue };

function control(type: number, size: number): Buffer {
  let low: number;
  let extra: number[] = [];
  if (size < 29) low = size;
  else if (size < 285) { low = 29; extra = [size - 29]; }
  else if (size < 65_821) { low = 30; extra = [(size - 285) >> 8, (size - 285) & 0xff]; }
  else { const value = size - 65_821; low = 31; extra = [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff]; }
  return type <= 7 ? Buffer.from([(type << 5) | low, ...extra]) : Buffer.from([low, type - 7, ...extra]);
}

function encode(value: MmdbValue): Buffer {
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    return Buffer.concat([control(2, bytes.length), bytes]);
  }
  if (typeof value === "boolean") return control(14, value ? 1 : 0);
  if (typeof value === "number") {
    const bytes: number[] = [];
    for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
    return Buffer.concat([control(6, bytes.length), Buffer.from(bytes)]);
  }
  if (Array.isArray(value)) return Buffer.concat([control(11, value.length), ...value.map(encode)]);
  const entries = Object.entries(value);
  return Buffer.concat([control(7, entries.length), ...entries.flatMap(([key, item]) => [encode(key), encode(item)])]);
}

function addressBits(address: string): number[] {
  const bytes: number[] = [];
  if (isIP(address) === 4) {
    bytes.push(...new Array<number>(12).fill(0), ...address.split(".").map(Number));
  } else {
    const [head, tail] = address.split("::") as [string, string | undefined];
    const groups = (text: string | undefined) => (text ? text.split(":").filter(Boolean).map((group) => Number.parseInt(group, 16)) : []);
    const left = groups(head);
    const right = groups(tail);
    for (const group of [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right]) bytes.push(group >> 8, group & 0xff);
  }
  return bytes.flatMap((byte) => Array.from({ length: 8 }, (_, bit) => (byte >> (7 - bit)) & 1));
}

interface TreeNode { children: Array<TreeNode | { data: number } | null> }

export interface MmdbNetwork { network: string; data: MmdbValue }

// Builds an IPv6 tree with 24-bit records, the layout GeoLite2 uses. IPv4 networks live under ::/96.
export function buildMmdb(networks: MmdbNetwork[], databaseType = "GeoLite2-City", buildEpoch = 1_795_000_000): Buffer {
  const root: TreeNode = { children: [null, null] };
  const dataParts: Buffer[] = [];
  const dataOffsets: number[] = [];
  let dataSize = 0;
  networks.forEach((entry, index) => {
    const [address, prefixText] = entry.network.split("/") as [string, string];
    const prefix = Number(prefixText) + (isIP(address) === 4 ? 96 : 0);
    const bits = addressBits(address);
    let node = root;
    for (let depth = 0; depth < prefix - 1; depth += 1) {
      const next = node.children[bits[depth]!];
      if (next && "children" in next) node = next;
      else node = node.children[bits[depth]!] = { children: [null, null] };
    }
    node.children[bits[prefix - 1]!] = { data: index };
    const encoded = encode(entry.data);
    dataOffsets.push(dataSize);
    dataParts.push(encoded);
    dataSize += encoded.length;
  });
  const order: TreeNode[] = [];
  const queue = [root];
  while (queue.length) {
    const node = queue.shift()!;
    order.push(node);
    for (const child of node.children) if (child && "children" in child) queue.push(child);
  }
  const nodeCount = order.length;
  const record = (child: TreeNode | { data: number } | null) => (!child ? nodeCount : "children" in child ? order.indexOf(child) : nodeCount + 16 + dataOffsets[child.data]!);
  const tree = Buffer.alloc(nodeCount * 6);
  order.forEach((node, index) => {
    tree.writeUIntBE(record(node.children[0]!), index * 6, 3);
    tree.writeUIntBE(record(node.children[1]!), index * 6 + 3, 3);
  });
  const metadata = encode({
    node_count: nodeCount,
    record_size: 24,
    ip_version: 6,
    database_type: databaseType,
    languages: ["en"],
    binary_format_major_version: 2,
    binary_format_minor_version: 0,
    build_epoch: buildEpoch,
    description: { en: "SRTL test database" }
  });
  return Buffer.concat([tree, Buffer.alloc(16), ...dataParts, Buffer.from([0xab, 0xcd, 0xef]), Buffer.from("MaxMind.com"), metadata]);
}

function names(en: string) {
  return { names: { en } };
}

const dayS = 24 * 60 * 60;

// A build date `days` ago, in seconds, as the database metadata stores it.
export function daysAgo(days: number, now = Date.now()): number {
  return Math.floor(now / 1000) - Math.round(days * dayS);
}

// 203.0.113.0/24 has a city in the United States, 198.51.100.0/24 only a country, 2001:db8::/32 a city in the Netherlands.
export function cityFixture(cityName = "Example City", databaseType = "GeoLite2-City", buildEpoch = daysAgo(1)): Buffer {
  return buildMmdb([
    { network: "203.0.113.0/24", data: { city: names(cityName), subdivisions: [{ iso_code: "TX", ...names("Texas") }], country: { iso_code: "US", ...names("United States") } } },
    { network: "198.51.100.0/24", data: { country: { iso_code: "US", ...names("United States") } } },
    { network: "2001:db8::/32", data: { city: names("Example Town"), country: { iso_code: "NL", ...names("Netherlands") } } }
  ], databaseType, buildEpoch);
}

export interface PackedCopy {
  compressed: Buffer;
  checksum: string;
  info: { edition: string; date: string; buildEpoch: number; builtAt: string; file: string; compression: string; sha256: string; size: number };
}

// The three release assets for a database, as scripts/geolite2.mjs writes them (with a faster brotli level).
export function packCopy(database: Buffer, buildEpoch: number): PackedCopy {
  const compressed = brotliCompressSync(database);
  const checksum = createHash("sha256").update(compressed).digest("hex");
  const builtAt = new Date(buildEpoch * 1000).toISOString();
  return {
    compressed,
    checksum: `${checksum}  GeoLite2-City.mmdb.br\n`,
    info: { edition: "GeoLite2-City", date: builtAt.slice(0, 10), buildEpoch, builtAt, file: "GeoLite2-City.mmdb.br", compression: "br", sha256: checksum, size: compressed.length }
  };
}

// A packed City fixture built `days` ago.
export function cityCopy(cityName: string, days: number, now = Date.now()): PackedCopy {
  const epoch = daysAgo(days, now);
  return packCopy(cityFixture(cityName, "GeoLite2-City", epoch), epoch);
}

// Writes a copy the way the image (bundled) or an earlier update (SRTL_GEOIP_DIR) leaves it.
export async function writeCopy(directory: string, copy: PackedCopy): Promise<void> {
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "GeoLite2-City.mmdb.br"), copy.compressed);
  await fs.writeFile(path.join(directory, "GeoLite2-City.json"), JSON.stringify(copy.info));
}

export interface FakeRelease {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  requests: string[];
  // What the release holds now; null is a release (or asset) that does not exist.
  copy: PackedCopy | null;
  status: number;
  // Replaces the published .sha256 file.
  checksum: string | null;
  // Replaces the downloaded database bytes.
  body: Buffer | null;
}

// Answers like github.com/ramphex/SRTL-Manager/releases/download/geolite2/<asset>.
export function fakeRelease(copy: PackedCopy | null): FakeRelease {
  const fake: FakeRelease = {
    requests: [],
    copy,
    status: 200,
    checksum: null,
    body: null,
    fetch: async (url) => {
      const asset = url.slice(url.lastIndexOf("/") + 1);
      fake.requests.push(asset);
      if (fake.status !== 200) return new Response("unavailable", { status: fake.status });
      if (!fake.copy) return new Response("Not Found", { status: 404 });
      if (asset === "GeoLite2-City.json") return new Response(JSON.stringify(fake.copy.info), { headers: { "content-type": "application/json" } });
      if (asset === "GeoLite2-City.mmdb.br.sha256") return new Response(fake.checksum ?? fake.copy.checksum);
      if (asset === "GeoLite2-City.mmdb.br") {
        const body = fake.body ?? fake.copy.compressed;
        return new Response(new Uint8Array(body), { headers: { "content-length": String(body.length) } });
      }
      return new Response("Not Found", { status: 404 });
    }
  };
  return fake;
}
