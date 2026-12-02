// A tiny MaxMind DB (mmdb) writer, a .tar.gz builder and fake MaxMind responses for the location database tests.
// Only documentation address ranges (RFC 5737 and RFC 3849) appear in the fixtures.
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { gzipSync } from "node:zlib";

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
export function buildMmdb(networks: MmdbNetwork[], databaseType = "GeoLite2-City"): Buffer {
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
    build_epoch: 1_795_000_000,
    description: { en: "SRTL test database" }
  });
  return Buffer.concat([tree, Buffer.alloc(16), ...dataParts, Buffer.from([0xab, 0xcd, 0xef]), Buffer.from("MaxMind.com"), metadata]);
}

function names(en: string) {
  return { names: { en } };
}

// 203.0.113.0/24 has a city in the United States, 198.51.100.0/24 only a country, 2001:db8::/32 a city in the Netherlands.
export function cityFixture(cityName = "Example City", databaseType = "GeoLite2-City"): Buffer {
  return buildMmdb([
    { network: "203.0.113.0/24", data: { city: names(cityName), subdivisions: [{ iso_code: "TX", ...names("Texas") }], country: { iso_code: "US", ...names("United States") } } },
    { network: "198.51.100.0/24", data: { country: { iso_code: "US", ...names("United States") } } },
    { network: "2001:db8::/32", data: { city: names("Example Town"), country: { iso_code: "NL", ...names("Netherlands") } } }
  ], databaseType);
}

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  header.write(`${Math.floor(1_795_000_000).toString(8).padStart(11, "0")}\0`, 136);
  header.write("        ", 148);
  header.write("0", 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return header;
}

export function buildTarGz(files: Array<{ name: string; content: Buffer }>): Buffer {
  const parts: Buffer[] = [];
  for (const file of files) {
    parts.push(tarHeader(file.name, file.content.length), file.content, Buffer.alloc((512 - (file.content.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

export function geoliteArchive(database: Buffer, edition = "20261128"): Buffer {
  return buildTarGz([
    { name: `GeoLite2-City_${edition}/COPYRIGHT.txt`, content: Buffer.from("test copyright\n") },
    { name: `GeoLite2-City_${edition}/GeoLite2-City.mmdb`, content: database }
  ]);
}

export interface FakeMaxmind {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  requests: Array<{ method: string; suffix: string; authorization: string | null }>;
  // What the next requests answer with.
  archive: Buffer;
  edition: string;
  status: number;
  checksum: string | null;
}

// Answers like download.maxmind.com: HEAD and GET for the archive, GET for its checksum.
export function fakeMaxmind(archive: Buffer, edition = "20261128"): FakeMaxmind {
  const fake: FakeMaxmind = {
    requests: [],
    archive,
    edition,
    status: 200,
    checksum: null,
    fetch: async (url, init) => {
      const suffix = new URL(url).searchParams.get("suffix") ?? "";
      const method = init.method ?? "GET";
      fake.requests.push({ method, suffix, authorization: new Headers(init.headers).get("authorization") });
      if (fake.status !== 200) return new Response("denied", { status: fake.status });
      const headers = { "content-disposition": `attachment; filename=GeoLite2-City_${fake.edition}.${suffix}` };
      if (suffix === "tar.gz.sha256") {
        const checksum = fake.checksum ?? createHash("sha256").update(fake.archive).digest("hex");
        return new Response(`${checksum}  GeoLite2-City_${fake.edition}.tar.gz\n`, { headers });
      }
      return new Response(method === "HEAD" ? null : new Uint8Array(fake.archive), { headers: { ...headers, "content-length": String(fake.archive.length) } });
    }
  };
  return fake;
}
