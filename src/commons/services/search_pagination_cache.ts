import type { RedisClientType } from 'redis';
import { config } from '../config.js';

/**
 * Redis-backed state for searchId-scoped, per-source pagination.
 *
 * Two kinds of records, both keyed by the client-supplied `searchId`:
 *
 *  - **Session** (`search_session:{searchId}`) — created by the API on the first
 *    (page 1) request. Its presence is what lets a page > 1 request be validated:
 *    an unknown/expired searchId on a later page is rejected rather than silently
 *    restarting. Stores the frozen `pageSize` so every page of a session splits
 *    the same way across sources.
 *
 *  - **Cursor** (`search_cursor:{searchId}:{endpointId}`) — written by each worker
 *    after it fetches its portion for one source-endpoint. Records the next
 *    upstream page and the intra-page offset to resume from, so the following
 *    request continues exactly where this one stopped (even mid-page).
 *
 * Records inherit the phrase-cache TTL (`CACHE_TTL_SECONDS`; 0 = no expiry).
 */

/** Resume position for a single source-endpoint within a search session. */
export interface EndpointCursor {
    /** Next upstream page to fetch. */
    page: number;
    /** Items already consumed from `page` — skipped on the next fetch. */
    offset: number;
    /** True once the source has no further upstream pages. */
    exhausted: boolean;
}

/** Per-searchId session metadata frozen at page 1. */
export interface SearchSession {
    query: string;
    /** Total items requested per page, split across the participating sources. */
    pageSize: number;
    /**
     * Source (plugin) names the session is scoped to, frozen at page 1 so every
     * page searches the same sources. Empty/omitted means all sources.
     */
    sources?: string[];
    createdAt: number;
}

const SESSION_PREFIX = 'search_session:';
const CURSOR_PREFIX = 'search_cursor:';

export class SearchPaginationCache {
    constructor(private readonly redis: RedisClientType) {}

    /** Stable cursor id for one source-endpoint. */
    static endpointId(categoryName: string, apiName: string, endPointName: string): string {
        return `${categoryName}:${apiName}:${endPointName}`;
    }

    private sessionKey(searchId: string): string {
        return `${SESSION_PREFIX}${searchId}`;
    }

    private cursorKey(searchId: string, endpointId: string): string {
        return `${CURSOR_PREFIX}${searchId}:${endpointId}`;
    }

    async getSession(searchId: string): Promise<SearchSession | null> {
        const raw = await this.redis.get(this.sessionKey(searchId));
        return raw ? (JSON.parse(raw) as SearchSession) : null;
    }

    async createSession(searchId: string, session: SearchSession): Promise<void> {
        await this.setJson(this.sessionKey(searchId), session);
    }

    async getCursor(searchId: string, endpointId: string): Promise<EndpointCursor | null> {
        const raw = await this.redis.get(this.cursorKey(searchId, endpointId));
        return raw ? (JSON.parse(raw) as EndpointCursor) : null;
    }

    async setCursor(searchId: string, endpointId: string, cursor: EndpointCursor): Promise<void> {
        await this.setJson(this.cursorKey(searchId, endpointId), cursor);
    }

    private async setJson(key: string, value: unknown): Promise<void> {
        const payload = JSON.stringify(value);
        const ttl = config.CACHE_TTL_SECONDS;
        if (ttl > 0) {
            await this.redis.set(key, payload, { EX: ttl });
        } else {
            await this.redis.set(key, payload);
        }
    }
}
