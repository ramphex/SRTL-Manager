import fs from "node:fs/promises";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SocketStackHelper } from "../src/server/lib/stackHelper";
import { evaluateStackHold, helperRefusedReason, holdReasonFromStatus } from "../src/server/lib/stackHold";
import { stackUrlProblem } from "../src/shared/stacks";
import type { Db } from "../src/server/db/database";
import { asInput, calls, changingCalls, cliFor, composeSource, hasPython, helperPath, makeHarness, rawRequest, request, run, secret, startHelper, stopHelper, waitForOperation, writeState, type Harness } from "./stackHelperHarness";

// What the helper must survive or refuse: broken addresses and patterns, compose files others can change, an
// update that would apply another setup, the worker's secret, and clients that never finish.

const urls: Array<[string, boolean]> = [
  ["http://127.0.0.1:8080/health", true],
  ["https://media.example.test", true],
  ["http://[::1]:8080/a?b=c#d", true],
  ["http://my_app:1/", true],
  ["http://[::1/health", false],
  ["http://[nope]/", false],
  ["http://[1:2]/", false],
  ["http://127.0.0.1:99999/", false],
  ["http://127.0.0.1:0/", false],
  ["http://127.0.0.1:abc/", false],
  ["http://", false],
  ["http://user:pass@host/", false],
  ["http://host/a b", false],
  ["http://host/\u001b[2J", false],
  ["http://hóst/", false],
  ["ftp://host/", false],
  ["file:///etc/passwd", false]
];

interface SavedStack {
  name: string;
  label: string;
  url?: string;
  mounts?: Array<Record<string, unknown>>;
}

describe.skipIf(!hasPython)("srtl-stack-helper hardening", () => {
  let harness: Harness;
  const sockets: net.Socket[] = [];
  const servers: net.Server[] = [];
  const cli = cliFor(() => harness);
  const stackFile = () => path.join(harness.root, "state", "stacks.json");
  const save = (stacks: unknown[], revision: string) => rawRequest(harness.socketPath, `${JSON.stringify({ v: 2, secret, action: "save-stacks", revision, stacks })}\n`);
  const states = async () => Object.fromEntries((await harness.client.status()).stacks.map((stack) => [stack.name, stack.state]));

  beforeEach(async () => {
    harness = await makeHarness({ discovery: true });
  });

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy();
    for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
    await stopHelper(harness);
    await fs.rm(harness.root, { recursive: true, force: true });
  });

  /** Changes the saved list by hand, as an older helper or an editor could have left it. */
  const editSaved = async (change: (stacks: SavedStack[]) => void) => {
    const file = JSON.parse(await fs.readFile(stackFile(), "utf8")) as { stacks: SavedStack[] };
    change(file.stacks);
    await fs.writeFile(stackFile(), JSON.stringify(file));
  };

  /** A server that answers every connection with the same bytes, or never. */
  const listen = async (answer: string | null): Promise<string> => {
    const server = net.createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => undefined);
      if (answer !== null) socket.end(answer);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  };

  describe("URL checks", () => {
    it("refuses a malformed address or port on save, by the same rules in SRTL and in the helper", async () => {
      const code = "import importlib.machinery, importlib.util, json, sys\nloader = importlib.machinery.SourceFileLoader('helper', sys.argv[1])\nspec = importlib.util.spec_from_loader('helper', loader)\nmodule = importlib.util.module_from_spec(spec)\nsys.modules['helper'] = module\nloader.exec_module(module)\nprint(json.dumps([module.url_problem(url) is None for url in json.loads(sys.argv[2])]))";
      const { stdout } = await run("python3", ["-c", code, helperPath, JSON.stringify(urls.map(([url]) => url))], { env: harness.env });
      expect(JSON.parse(stdout)).toEqual(urls.map(([, good]) => good));
      expect(urls.map(([url]) => stackUrlProblem(url) === null)).toEqual(urls.map(([, good]) => good));

      await startHelper(harness);
      const list = await harness.client.listStacks();
      for (const [url] of urls.filter(([, good]) => !good)) {
        const answer = await save(list.stacks.map((stack) => (stack.name === "media" ? { ...asInput(stack), url } : asInput(stack))), list.revision);
        expect(answer, url).toMatchObject({ ok: false, error: "bad_request" });
      }
    });

    it("shows a stack with a bad saved address as broken, keeps the rest working, and takes the repair", async () => {
      await startHelper(harness);
      await editSaved((stacks) => {
        stacks.find((stack) => stack.name === "media")!.url = "http://[::1/health";
        stacks.find((stack) => stack.name === "remote")!.url = "http://127.0.0.1:99999/";
      });
      const status = await harness.client.status();
      expect(Object.fromEntries(status.stacks.map((stack) => [stack.name, stack.state]))).toEqual({ nas: "up", remote: "unknown", media: "unknown", srtl: "up" });
      expect(status.stacks.find((stack) => stack.name === "remote")!.problem).toContain("port");
      // SRTL does not take storage it cannot check for up.
      expect(holdReasonFromStatus(status)).toBe("Remote mount is in an unknown state");

      const list = await harness.client.listStacks();
      expect(list.problem).toBeNull();
      expect(list.stacks.map((stack) => [stack.name, Boolean(stack.problem)])).toEqual([["nas", false], ["remote", true], ["media", true], ["srtl", false]]);
      const check = await cli("validate-config");
      expect(check.code).toBe(78);
      expect(check.stderr).toContain("stack media: ");

      const repaired = await harness.client.saveStacks(list.stacks.map((stack) => ({ ...asInput(stack), url: null })), list.revision);
      expect(repaired.stacks.every((stack) => !stack.problem)).toBe(true);
      expect(await states()).toEqual({ nas: "up", remote: "up", media: "up", srtl: "up" });
    });

    it("still starts everything at boot when a gate has a bad saved address", async () => {
      await startHelper(harness);
      await stopHelper(harness);
      await editSaved((stacks) => { stacks.find((stack) => stack.name === "remote")!.url = "http://[::1/health"; });
      await writeState(harness, (state) => {
        for (const stack of Object.values(state.stacks)) for (const item of stack.containers) if (item.restartPolicy !== "no") item.status = "exited";
      });
      const boot = await cli("boot");
      expect(boot.code, boot.stdout + boot.stderr).toBe(0);
      expect((await changingCalls(harness)).map((call) => call.split("@")[1]).sort()).toEqual(["media", "remote", "srtl"]);
    });

    it("reports a server that answers nonsense, or never, as that stack's problem alone", async () => {
      await startHelper(harness);
      const nonsense = await listen("not http at all\r\n\r\n");
      const silent = await listen(null);
      await editSaved((stacks) => {
        stacks.find((stack) => stack.name === "media")!.url = nonsense;
        stacks.find((stack) => stack.name === "remote")!.url = silent;
      });
      const started = Date.now();
      expect(await states()).toEqual({ nas: "up", remote: "starting", media: "starting", srtl: "up" });
      expect(Date.now() - started).toBeLessThan(13_000);
    }, 20_000);
  });

  describe("updates", () => {
    const update = async () => waitForOperation(harness, (await harness.client.act("update", "media")).id!);
    const label = (labels: Record<string, string>) => writeState(harness, (state) => { state.stacks[harness.dirs.media]!.containers[0]!.labels = labels; });

    it.each([
      ["other compose files", () => ({ "com.docker.compose.project.config_files": `${harness.dirs.media}/docker-compose.yml,${harness.dirs.media}/extra.yml` }), /started with .*extra\.yml, but an update would use/],
      ["another project name", () => ({ "com.docker.compose.project": "media-old" }), /runs as project media-old, but an update would use project media/],
      ["another env file", () => ({ "com.docker.compose.project.environment_file": `${harness.dirs.media}/prod.env` }), /--env-file .*prod\.env/]
    ] as const)("refuses when the running containers use %s", async (_name, labels, message) => {
      await startHelper(harness);
      await label(labels());
      await fs.rm(harness.callsPath, { force: true });
      const page = await update();
      expect(page.state).toBe("failed");
      expect(page.result).toMatch(message);
      expect(await changingCalls(harness)).toEqual([]);
      expect(await states()).toMatchObject({ media: "up" });
    });

    it("refuses when a container of the same project runs from another folder", async () => {
      await startHelper(harness);
      await writeState(harness, (state) => { state.stacks[harness.dirs.other]!.project = "media"; });
      await fs.rm(harness.callsPath, { force: true });
      const page = await update();
      expect(page.state).toBe("failed");
      expect(page.result).toContain(`other-app-1 was started from ${harness.dirs.other}`);
      expect(await changingCalls(harness)).toEqual([]);
    });

    it("uses exactly the files COMPOSE_FILE names, and accepts an older container that names fewer", async () => {
      await fs.writeFile(path.join(harness.dirs.media, "extra.yml"), "services: {}\n", { mode: 0o644 });
      await fs.writeFile(path.join(harness.dirs.media, ".env"), "COMPOSE_FILE=docker-compose.yml:extra.yml\n", { mode: 0o600 });
      await startHelper(harness);
      await writeState(harness, (state) => {
        const stack = state.stacks[harness.dirs.media]!;
        stack.containers.push({ ...stack.containers[0]!, id: "media-newer", name: "media-newer-1", created: "2026-02-01T00:00:00Z", labels: { "com.docker.compose.project.config_files": `${harness.dirs.media}/docker-compose.yml,${harness.dirs.media}/extra.yml` } });
      });
      await fs.rm(harness.callsPath, { force: true });
      const page = await update();
      expect(page.state, page.result ?? "").toBe("succeeded");
      expect(await changingCalls(harness)).toEqual([
        "compose -f docker-compose.yml -f extra.yml --progress plain pull @media",
        "compose -f docker-compose.yml -f extra.yml --progress plain up -d --pull never @media"
      ]);
    });

    it("refuses to create missing containers under another setup too", async () => {
      await startHelper(harness);
      await label({ "com.docker.compose.project": "media-old" });
      await writeState(harness, (state) => { state.stacks[harness.dirs.media]!.services.push("cache"); });
      await fs.rm(harness.callsPath, { force: true });
      const page = await waitForOperation(harness, (await harness.client.act("start", "media")).id!);
      expect(page.state).toBe("failed");
      expect(await changingCalls(harness)).toEqual([]);
      const byHand = await cli("start", "media");
      expect(byHand.code).toBe(1);
      expect(byHand.stdout).toContain("runs as project media-old");
      expect(byHand.stderr).not.toContain("Traceback");
    });
  });

  describe("compose folders others can write to", () => {
    const folder = () => harness.dirs.media;
    const cases: Array<[string, () => Promise<unknown>]> = [
      ["the folder, by its group", () => fs.chmod(folder(), 0o775)],
      ["the folder, by everyone", () => fs.chmod(folder(), 0o757)],
      ["the compose file, by its group", () => fs.chmod(path.join(folder(), "docker-compose.yml"), 0o664)],
      ["a parent folder, by its group", () => fs.chmod(path.dirname(folder()), 0o775)],
      ["the .env file, by its group", async () => {
        await fs.writeFile(path.join(folder(), ".env"), "A=1\n");
        await fs.chmod(path.join(folder(), ".env"), 0o660);
      }],
      ["the folder a linked compose file is in", async () => {
        const shared = path.join(harness.root, "shared");
        await fs.mkdir(shared);
        await fs.rename(path.join(folder(), "docker-compose.yml"), path.join(shared, "real.yml"));
        await fs.symlink(path.join(shared, "real.yml"), path.join(folder(), "docker-compose.yml"));
        await fs.chmod(shared, 0o777);
      }],
      ["a compose file it includes", async () => {
        await fs.writeFile(path.join(folder(), "docker-compose.yml"), "include:\n  - path: parts/app.yml\nservices: {}\n");
        await fs.mkdir(path.join(folder(), "parts"));
        await fs.writeFile(path.join(folder(), "parts", "app.yml"), "services: {}\n");
        await fs.chmod(path.join(folder(), "parts", "app.yml"), 0o666);
      }]
    ];

    it.each(cases)("runs no action when someone else can write %s", async (_name, open) => {
      await startHelper(harness);
      await open();
      await fs.rm(harness.callsPath, { force: true });
      for (const action of ["start", "stop", "restart", "update"] as const) {
        await expect(harness.client.act(action, "media"), action).rejects.toMatchObject({ code: "unsafe_folder" });
      }
      expect(await changingCalls(harness)).toEqual([]);
      const media = (await harness.client.status()).stacks.find((stack) => stack.name === "media")!;
      // It runs, so it is up; the problem says what to fix.
      expect(media.state).toBe("up");
      expect(media.problem).toMatch(/can be written by (?:group|everyone)/);
      // Compose never reads such a folder, not even for the status.
      expect((await calls(harness)).filter((call) => call.args[0] === "compose" && call.cwd === folder())).toEqual([]);
    });

    it("does not take such a project into the list, and says why, but keeps one that is already there", async () => {
      await startHelper(harness);
      await fs.chmod(harness.dirs.other, 0o775);
      await fs.chmod(harness.dirs.media, 0o775);
      const found = await harness.client.stackCandidates();
      expect(found.candidates.find((candidate) => candidate.target === harness.dirs.other)!.problem).toContain("can be written by group");
      expect(found.candidates.find((candidate) => candidate.target === harness.dirs.outside)!.problem).toBeNull();
      const list = await harness.client.listStacks();
      expect(list.stacks.find((stack) => stack.name === "media")!.problem).toContain("can be written by group");
      const current = list.stacks.map(asInput);
      const added = { ...current[2]!, name: "other", source: composeSource(harness.dirs.other) };
      expect(await save([...current, added], list.revision)).toMatchObject({ ok: false, error: "unsafe_folder" });
      expect(await save(current.map((stack) => (stack.name === "media" ? { ...stack, label: "Media" } : stack)), list.revision)).toMatchObject({ ok: true });
    });

    it("still starts and stops its existing containers in an ordered start and stop, without Compose", async () => {
      await startHelper(harness);
      await fs.chmod(harness.dirs.media, 0o775);
      await fs.rm(harness.callsPath, { force: true });
      expect((await waitForOperation(harness, (await harness.client.orderedStop()).id!)).state).toBe("succeeded");
      expect(await states()).toMatchObject({ media: "down" });
      const started = await waitForOperation(harness, (await harness.client.orderedStart()).id!);
      expect(started.state, started.lines.map((line) => line.text).join("\n")).toBe("succeeded");
      expect(await states()).toMatchObject({ media: "up", remote: "up" });
      const mine = (await calls(harness)).filter((call) => call.args.includes("media-server-1")).map((call) => call.args.join(" "));
      expect(mine).toEqual(["stop -t 10 media-server-1", "start media-server-1"]);
      expect((await calls(harness)).filter((call) => call.args[0] === "compose" && call.cwd === folder())).toEqual([]);
    });

    it("follows links out of allowed_roots", async () => {
      const config = await fs.readFile(harness.configPath, "utf8");
      const link = path.join(harness.root, "stacks", "linked");
      await fs.symlink(harness.dirs.outside, link);
      await fs.writeFile(harness.configPath, config.replace("[helper]", `[helper]\nallowed_roots = ["${path.join(harness.root, "stacks")}"]`));
      await writeState(harness, (state) => {
        state.stacks[link] = state.stacks[harness.dirs.outside]!;
        delete state.stacks[harness.dirs.outside];
      });
      await startHelper(harness);
      const found = await harness.client.stackCandidates();
      expect(found.candidates.map((candidate) => candidate.target)).not.toContain(link);
      expect(found.candidates.map((candidate) => candidate.target)).toContain(harness.dirs.other);
    });
  });

  describe("the worker's secret", () => {
    const worker = () => new SocketStackHelper({ socketPath: harness.socketPath, secretFile: path.join(harness.root, "status-secret") }, 15_000);

    it("reads the status and nothing else", async () => {
      await startHelper(harness);
      expect((await worker().status()).stacks).toHaveLength(4);
      await fs.rm(harness.callsPath, { force: true });
      const list = await harness.client.listStacks();
      const refused: Array<Promise<unknown>> = [
        worker().act("restart", "media"),
        worker().act("start", "nope"),
        worker().orderedStart(),
        worker().orderedStop(),
        worker().checkUpdates(),
        worker().setAutostart(false),
        worker().holdNextBoot(true),
        worker().logs("media", null, 10),
        worker().stats(),
        worker().listStacks(),
        worker().stackCandidates(),
        worker().saveStacks(list.stacks.map(asInput), list.revision),
        worker().updateHelper("0.1.9"),
        worker().operation("0".repeat(16), 0)
      ];
      for (const result of await Promise.allSettled(refused)) expect(result).toMatchObject({ status: "rejected", reason: { code: "not_allowed" } });
      expect(await changingCalls(harness)).toEqual([]);
    });

    it("is not needed by an install from before it existed", async () => {
      await fs.rm(path.join(harness.root, "status-secret"));
      await startHelper(harness);
      expect((await harness.client.status()).stacks).toHaveLength(4);
      const check = await cli("validate-config");
      expect(check.code, check.stderr).toBe(0);
      expect(check.stdout).toContain("srtl-stack-helper setup");
      // An empty or missing secret never matches the missing one.
      for (const guess of ["", null, undefined]) expect(await rawRequest(harness.socketPath, `${JSON.stringify({ v: 1, secret: guess, action: "status" })}\n`)).toMatchObject({ ok: false, error: "unauthorized" });
    });

    it("says which secret SRTL's worker holds", async () => {
      await startHelper(harness);
      const hold = (service: string, file: string) => writeState(harness, (state) => { state.stacks[harness.dirs.srtl]!.containers.find((item) => item.service === service)!.sources = [path.join(harness.root, file)]; });
      await hold("api", "secret");
      await hold("worker", "secret");
      expect((await harness.client.status()).workerSecret).toBe("full");
      await hold("worker", "status-secret");
      await new Promise((resolve) => setTimeout(resolve, 3_100)); // past the helper's short status cache
      const status = await harness.client.status();
      expect(status.workerSecret).toBe("status");
      expect(JSON.stringify(status)).not.toContain("fullSecret");
    });

    it("holds SRTL's file work when it is refused or unreadable, not when no helper is there", async () => {
      await startHelper(harness);
      const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) } as unknown as Db;
      const reason = async (secretFile: string, socketPath = harness.socketPath) => (await evaluateStackHold(db, new SocketStackHelper({ socketPath, secretFile }))).reason;
      expect(await reason(path.join(harness.root, "status-secret"))).toBeNull();
      await fs.writeFile(path.join(harness.root, "wrong"), "y".repeat(40));
      expect(await reason(path.join(harness.root, "wrong"))).toBe(helperRefusedReason);
      expect(await reason(path.join(harness.root, "missing"))).toBe(helperRefusedReason);
      expect(await reason(path.join(harness.root, "missing"), path.join(harness.root, "no.sock"))).toBeNull();
    });
  });

  describe("small things", () => {
    const slowPattern = "(?:(?:.?){99}){99}Z";

    it("does not hang on a filesystem pattern that backtracks: refused on save, reported when saved before", async () => {
      await writeMount(`fuse.${"a".repeat(60)}`);
      await startHelper(harness);
      const list = await harness.client.listStacks();
      const slow = list.stacks.map(asInput).map((stack) => (stack.name === "remote" ? { ...stack, mounts: [{ ...stack.mounts[0]!, fstype: slowPattern }] } : stack));
      const started = Date.now();
      const answer = await save(slow, list.revision);
      expect(answer).toMatchObject({ ok: false, error: "bad_request" });
      expect(answer.message).toContain("too long to match");

      await editSaved((stacks) => { stacks.find((stack) => stack.name === "remote")!.mounts![0]!.fstype = slowPattern; });
      expect(await states()).toMatchObject({ nas: "up", media: "up", srtl: "up", remote: "starting" });
      expect(Date.now() - started).toBeLessThan(20_000);
    }, 40_000);

    async function writeMount(type: string): Promise<void> {
      const file = path.join(harness.root, "mountinfo");
      await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("fuse.example", type));
    }

    it("answers SRTL while other clients hold connections open without finishing a request", async () => {
      await startHelper(harness);
      for (let index = 0; index < 80; index += 1) {
        const socket = net.createConnection({ path: harness.socketPath });
        socket.on("error", () => undefined);
        socket.on("connect", () => socket.write("{"));
        sockets.push(socket);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      const started = Date.now();
      for (let index = 0; index < 5; index += 1) expect((await harness.client.status()).stacks).toHaveLength(4);
      expect(Date.now() - started).toBeLessThan(3_000);
      // A client that keeps sending a byte at a time is cut off too.
      const answered = await new Promise<string>((resolve) => {
        const socket = net.createConnection({ path: harness.socketPath });
        sockets.push(socket);
        const drip = setInterval(() => socket.write(" "), 200);
        socket.on("error", () => undefined);
        socket.on("data", (chunk) => { clearInterval(drip); resolve(chunk.toString()); });
      });
      expect(answered).toContain("did not arrive in time");
    }, 20_000);

    it("writes no escape codes to the terminal and refuses them on save", async () => {
      await startHelper(harness);
      const list = await harness.client.listStacks();
      const bad = "/mnt/\u001b]0;title\u0007\u009b2J";
      const refused = await save(list.stacks.map(asInput).map((stack) => (stack.name === "remote" ? { ...stack, mounts: [{ ...stack.mounts[0]!, path: bad }] } : stack)), list.revision);
      expect(refused).toMatchObject({ ok: false, error: "bad_request" });
      expect(await save(list.stacks.map(asInput).map((stack) => (stack.name === "remote" ? { ...stack, label: "a\u001b[2Jb" } : stack)), list.revision)).toMatchObject({ ok: false, error: "bad_request" });
      await editSaved((stacks) => {
        const remote = stacks.find((stack) => stack.name === "remote")!;
        remote.label = "Remote \u001b[31mmount";
        remote.mounts![0]!.path = bad;
      });
      for (const command of [["status"], ["check"], ["stacks"], ["validate-config"], ["candidates"], ["restart", "remote"]]) {
        const result = await cli(...command);
        // eslint-disable-next-line no-control-regex
        expect(result.stdout + result.stderr, command.join(" ")).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
      }
      expect(harness.output).not.toContain("\u001b");
      expect(await states()).toMatchObject({ media: "up", srtl: "up" });
    });

    it("keeps answering after a request that is not finished, not JSON, or nested without end", async () => {
      await startHelper(harness);
      for (const payload of ["nonsense\n", `${"[".repeat(200_000)}\n`, `${" ".repeat(300_000)}\n`]) expect(await rawRequest(harness.socketPath, payload)).toMatchObject({ ok: false, error: "bad_request" });
      expect(await rawRequest(harness.socketPath, request({ action: "status" }))).toMatchObject({ ok: true });
    });
  });
});
