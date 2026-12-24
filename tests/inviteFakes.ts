import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";

// A fake plex.tv, clients.plex.tv, Plex Media Server and Jellyfin for the invitation tests. Nothing real is contacted,
// and no real account is ever created or shared with.

export interface FakeJellyfinUser { id: string; name: string; password: string; policy: Record<string, unknown> }
export interface FakeShare { id: string; userId: string; username: string; sectionIds: number[]; accepted: boolean; accessToken: string }

export class InviteFakes {
  app: FastifyInstance = fastify();
  base = "";
  readonly jellyfinKey = "jf-test-key";
  readonly ownerToken = "owner-token-test";
  readonly machine = "machine-test-1";
  /** plex.tv account per token: the owner and the people who join. */
  plexAccounts = new Map<string, { id: number; username: string; title: string; email: string | null }>([
    ["owner-token-test", { id: 100, username: "owner_01", title: "owner_01", email: null }],
    ["joiner-token-1", { id: 501, username: "alex_03", title: "alex_03", email: "alex_03@example.invalid" }],
    ["joiner-token-2", { id: 502, username: "sam_07", title: "sam_07", email: null }]
  ]);
  /** The token the next PIN approves with, after `pinApprovedAfter` polls. */
  pinToken = "joiner-token-1";
  pinApprovedAfter = 1;
  pinPolls = new Map<number, number>();
  nextPin = 900;
  jellyfinUsers: FakeJellyfinUser[] = [{ id: "jf-admin", name: "admin", password: "x", policy: { IsAdministrator: true, IsDisabled: false, AuthenticationProviderId: "Default", PasswordResetProviderId: "Default" } }];
  jellyfinLibraries = [{ ItemId: "lib-movies", Name: "Movies", CollectionType: "movies" }, { ItemId: "lib-shows", Name: "Shows", CollectionType: "tvshows" }, { ItemId: "lib-kids", Name: "Kids", CollectionType: "movies" }];
  plexSections = [{ key: "1", id: "7001", title: "Movies", type: "movie" }, { key: "2", id: "7002", title: "TV Shows", type: "show" }, { key: "5", id: "7005", title: "Music", type: "artist" }];
  shares: FakeShare[] = [];
  nextShare = 40;
  /** Fail these "METHOD /path" requests with a 500. */
  failing = new Set<string>();
  /** Do these "METHOD /path" requests, then drop the connection without answering, as a timeout or restart would. */
  losingReply = new Set<string>();
  /** Answer these "METHOD /path" requests with a web page, as a maintenance page would. */
  maintenance = new Set<string>();
  jellyfinOffline = false;
  requests: string[] = [];

  async start(): Promise<void> {
    this.app.all("/*", async (request, reply) => this.handle(request, reply));
    await this.app.listen({ host: "127.0.0.1", port: 0 });
    const address = this.app.server.address();
    if (!address || typeof address === "string") throw new Error("fake server did not bind");
    this.base = `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    await this.app.close();
  }

  jellyfinUser(name: string): FakeJellyfinUser | undefined {
    return this.jellyfinUsers.find((user) => user.name === name);
  }

  private handle(request: FastifyRequest, reply: FastifyReply) {
    const url = new URL(request.url, "http://fake");
    const [, prefix, ...rest] = url.pathname.split("/");
    const route = `/${rest.join("/")}`;
    const key = `${request.method} /${prefix}${route}`;
    this.requests.push(key);
    if (this.failing.has(key)) return reply.code(500).send({ error: "failing on purpose" });
    if (this.maintenance.has(key)) return reply.type("text/html").send("<html><body>Back soon</body></html>");
    if (this.losingReply.has(key)) {
      const unsent = { code: () => unsent, type: () => unsent, send: () => unsent } as unknown as FastifyReply;
      this.route(request, unsent, prefix, route);
      reply.hijack();
      request.raw.socket.destroy();
      return reply;
    }
    return this.route(request, reply, prefix, route);
  }

  private route(request: FastifyRequest, reply: FastifyReply, prefix: string | undefined, route: string) {
    if (prefix === "jf") return this.jellyfin(request, reply, route);
    if (prefix === "plextv") return this.plexTv(request, reply, route);
    if (prefix === "plexclients") return this.plexClients(request, reply, route);
    if (prefix === "pms") return this.pms(request, reply, route);
    return reply.code(404).send({ error: "unknown" });
  }

  private jellyfin(request: FastifyRequest, reply: FastifyReply, route: string) {
    if (this.jellyfinOffline) return reply.code(503).send({ error: "offline" });
    if (!String(request.headers.authorization ?? "").includes(`Token="${this.jellyfinKey}"`)) return reply.code(401).send({ error: "bad key" });
    if (request.method === "GET" && route === "/System/Info") return { ServerName: "Test Jellyfin", Version: "10.10.0" };
    if (request.method === "GET" && route === "/Users") return this.jellyfinUsers.map((user) => ({ Id: user.id, Name: user.name, Policy: user.policy }));
    if (request.method === "GET" && route === "/Library/VirtualFolders") return this.jellyfinLibraries;
    if (request.method === "POST" && route === "/Users/New") {
      const body = request.body as { Name?: string; Password?: string };
      if (!body.Name || this.jellyfinUsers.some((user) => user.name.toLowerCase() === body.Name!.toLowerCase())) return reply.code(400).send("User exists");
      const user: FakeJellyfinUser = { id: `jf-${this.jellyfinUsers.length + 1}`, name: body.Name, password: body.Password ?? "", policy: { IsAdministrator: false, IsDisabled: false, EnableAllFolders: true, EnabledFolders: [], AuthenticationProviderId: "Default", PasswordResetProviderId: "Default" } };
      this.jellyfinUsers.push(user);
      return { Id: user.id, Name: user.name, Policy: user.policy };
    }
    const userMatch = route.match(/^\/Users\/([^/]+)(\/Policy)?$/);
    if (userMatch) {
      const user = this.jellyfinUsers.find((entry) => entry.id === decodeURIComponent(userMatch[1]!));
      if (!user) return reply.code(404).send({ error: "no user" });
      if (request.method === "GET" && !userMatch[2]) return { Id: user.id, Name: user.name, Policy: user.policy };
      if (request.method === "POST" && userMatch[2]) {
        const policy = request.body as Record<string, unknown>;
        // Jellyfin replaces the whole policy and refuses one without its provider ids.
        if (!policy.AuthenticationProviderId || !policy.PasswordResetProviderId) return reply.code(400).send({ error: "provider ids required" });
        user.policy = policy;
        return reply.code(204).send();
      }
      if (request.method === "DELETE" && !userMatch[2]) {
        this.jellyfinUsers = this.jellyfinUsers.filter((entry) => entry !== user);
        return reply.code(204).send();
      }
    }
    return reply.code(404).send({ error: "unknown jellyfin route" });
  }

  private plexTv(request: FastifyRequest, reply: FastifyReply, route: string) {
    if (!request.headers["x-plex-client-identifier"]) return reply.code(400).send({ error: "client identifier required" });
    if (request.method === "POST" && route === "/api/v2/pins") {
      const id = this.nextPin++;
      return { id, code: `PIN${id}`, expiresAt: new Date(Date.now() + 900_000).toISOString(), authToken: null };
    }
    const pin = route.match(/^\/api\/v2\/pins\/(\d+)$/);
    if (pin) {
      const id = Number(pin[1]);
      const polls = (this.pinPolls.get(id) ?? 0) + 1;
      this.pinPolls.set(id, polls);
      return { id, code: `PIN${id}`, expiresAt: new Date(Date.now() + 900_000).toISOString(), authToken: polls > this.pinApprovedAfter ? this.pinToken : null };
    }
    const token = String(request.headers["x-plex-token"] ?? "");
    const account = this.plexAccounts.get(token);
    if (!account) return reply.code(401).send("unauthorized");
    if (route === "/api/v2/user") return account;
    if (token !== this.ownerToken) return reply.code(403).send("not the owner");
    if (route === `/api/servers/${this.machine}` && request.method === "GET") {
      return reply.type("application/xml").send(`<MediaContainer size="1"><Server machineIdentifier="${this.machine}" name="Test">${this.plexSections.map((section) => `<Section id="${section.id}" key="${section.key}" title="${section.title}" type="${section.type}"/>`).join("")}</Server></MediaContainer>`);
    }
    if (route === `/api/servers/${this.machine}/shared_servers`) {
      if (request.method === "GET") {
        return reply.type("application/xml").send(`<MediaContainer size="${this.shares.length}">${this.shares.map((share) => `<SharedServer id="${share.id}" username="${share.username}" userID="${share.userId}" accessToken="${share.accepted ? share.accessToken : ""}" acceptedAt="${share.accepted ? 1 : 0}"/>`).join("")}</MediaContainer>`);
      }
      if (request.method === "POST") {
        const body = request.body as { server_id?: string; shared_server?: { library_section_ids?: number[]; invited_email?: string } };
        const invited = [...this.plexAccounts.values()].find((entry) => entry.email === body.shared_server?.invited_email || entry.username === body.shared_server?.invited_email);
        if (!invited || body.server_id !== this.machine) return reply.code(400).send({ error: "bad invite" });
        const share: FakeShare = { id: String(this.nextShare++), userId: String(invited.id), username: invited.username, sectionIds: body.shared_server?.library_section_ids ?? [], accepted: false, accessToken: `server-token-${invited.id}` };
        this.shares.push(share);
        return reply.type("application/xml").send(`<SharedServer id="${share.id}"/>`);
      }
    }
    const shareMatch = route.match(new RegExp(`^/api/servers/${this.machine}/shared_servers/(\\d+)$`));
    if (shareMatch && request.method === "DELETE") {
      const before = this.shares.length;
      this.shares = this.shares.filter((share) => share.id !== shareMatch[1]);
      return before === this.shares.length ? reply.code(404).send("") : reply.code(200).send("");
    }
    return reply.code(404).send({ error: "unknown plex.tv route" });
  }

  private plexClients(request: FastifyRequest, reply: FastifyReply, route: string) {
    const account = this.plexAccounts.get(String(request.headers["x-plex-token"] ?? ""));
    if (!account) return reply.code(401).send("unauthorized");
    const owner = this.plexAccounts.get(this.ownerToken)!;
    if (request.method === "GET" && route === "/api/v2/shared_servers/invites/received/pending") {
      return this.shares.filter((share) => share.userId === String(account.id) && !share.accepted)
        .map((share) => ({ id: Number(share.id) + 1000, owner: { id: owner.id, username: owner.username }, sharedServers: [{ id: Number(share.id), machineIdentifier: this.machine }] }));
    }
    const accept = route.match(/^\/api\/v2\/shared_servers\/(\d+)\/accept$/);
    if (accept && request.method === "POST") {
      const share = this.shares.find((entry) => entry.id === accept[1] && entry.userId === String(account.id));
      if (!share) return reply.code(404).send({ error: "no invite" });
      share.accepted = true;
      return reply.code(204).send();
    }
    return reply.code(404).send({ error: "unknown clients.plex.tv route" });
  }

  private pms(request: FastifyRequest, reply: FastifyReply, route: string) {
    if (request.headers["x-plex-token"] !== this.ownerToken) return reply.code(401).send({ error: "bad token" });
    if (route === "/identity") return { MediaContainer: { machineIdentifier: this.machine, version: "1.43.0" } };
    if (route === "/library/sections") return { MediaContainer: { Directory: this.plexSections.map((section) => ({ key: section.key, type: section.type, title: section.title })) } };
    return reply.code(404).send({ error: "unknown pms route" });
  }
}
