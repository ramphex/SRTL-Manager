import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sql } from "drizzle-orm";
import { clientBucket } from "../clientAddress";
import { ConcurrencyGate } from "../concurrencyGate";
import type { Db } from "../db/database";
import { AppError } from "../errors";
import { parseSearchQuery } from "../../shared/search";
import { maxSearchLength, maxSearchWords } from "./textSearch";

/** The library search box asks again on every keystroke, so this leaves room for fast typing. */
export const searchesPerMinute = 240;
/** A search over 100,000 links takes a few hundred milliseconds. */
export const searchStatementTimeoutMs = 5_000;
/** Of the pool's ten connections, so searches always leave most of them for everything else. */
const searchSlots = 2;
const searchWaitMs = 15_000;
const rememberedSearchMs = 10 * 60_000;
const rememberedSearchLimit = 1_000;
/** Ends a request nobody is waiting for any more. The client never sees it. */
const clientClosedRequest = 499;

function searchBusy(): AppError {
  return new AppError("The search took too long. Try again with fewer or more specific words.", 503, { code: "search_timeout" });
}

function wasCancelled(error: unknown): boolean {
  for (let current = error; current && typeof current === "object"; current = (current as { cause?: unknown }).cause) {
    if ((current as { code?: unknown }).code === "57014") return true;
  }
  return false;
}

export interface SearchRequest {
  search: string;
  offset: number;
  /** Everything else that makes this search different from another. */
  filters: unknown;
}

/**
 * Bounds what library searches may cost: the size of one search, how many an account may start a minute, how many
 * run at once, and how long the database works on each. One account runs one search at a time.
 */
export class SearchGuard {
  private readonly gate = new ConcurrencyGate(searchSlots, { perKey: 1, maxWaiting: 100, maxWaitingPerKey: 50, waitMs: searchWaitMs });
  private readonly startedSearches = new Map<string, number>();
  private readonly countSearch: ReturnType<FastifyInstance["createRateLimit"]>;

  constructor(app: FastifyInstance, private readonly db: Db) {
    this.countSearch = app.createRateLimit({ max: searchesPerMinute, timeWindow: 60_000, keyGenerator: (request) => SearchGuard.requester(request) });
  }

  private static requester(request: FastifyRequest): string {
    return request.adminSession ? `user:${request.adminSession.userId}` : `client:${clientBucket(request.ip)}`;
  }

  async run<T>(request: FastifyRequest, reply: FastifyReply, input: SearchRequest, search: (db: Db) => Promise<T>): Promise<T | FastifyReply> {
    // Typing on cancels the search before it. One still waiting for its turn then gives its place up.
    const clientGone = new AbortController();
    reply.raw.once("close", () => clientGone.abort());
    if (input.search.length > maxSearchLength) throw new AppError(`Search for at most ${maxSearchLength} characters.`, 400, { code: "search_too_long" });
    if (parseSearchQuery(input.search).length > maxSearchWords) throw new AppError(`Search for at most ${maxSearchWords} words.`, 400, { code: "search_too_long" });
    const requester = SearchGuard.requester(request);
    await this.count(request, reply, requester, input);
    const release = await this.gate.acquire(requester, clientGone.signal);
    if (clientGone.signal.aborted) {
      release?.();
      return reply.code(clientClosedRequest).send();
    }
    if (!release) throw searchBusy();
    try {
      return await this.db.transaction(async (transaction) => {
        await transaction.execute(sql.raw(`set local statement_timeout = ${searchStatementTimeoutMs}`));
        return search(transaction as unknown as Db);
      });
    } catch (error) {
      if (wasCancelled(error)) throw searchBusy();
      throw error;
    } finally {
      release();
    }
  }

  /** Later pages of a search already counted are free: a broad word has hundreds of them. */
  private async count(request: FastifyRequest, reply: FastifyReply, requester: string, input: SearchRequest): Promise<void> {
    const key = JSON.stringify([requester, input.search, input.filters]);
    const now = Date.now();
    const started = this.startedSearches.get(key);
    if (input.offset > 0 && started !== undefined && now - started < rememberedSearchMs) return;
    const limit = await this.countSearch(request);
    if (!limit.isAllowed && limit.isExceeded) {
      reply.header("Retry-After", String(limit.ttlInSeconds));
      throw new AppError("Too many searches. Try again shortly.", 429, { code: "rate_limited" });
    }
    this.startedSearches.delete(key);
    this.startedSearches.set(key, now);
    if (this.startedSearches.size > rememberedSearchLimit) this.startedSearches.delete(this.startedSearches.keys().next().value!);
  }
}
