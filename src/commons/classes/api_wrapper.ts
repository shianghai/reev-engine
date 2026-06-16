import BaseApi from './base_api.js';
import type { AxiosResponse } from 'axios';
import type { SchemaMapperEntry } from '../types/config.js';
import type { ParsedApiResponse } from '../types/engine.js';

/**
 * Abstract base class for all API wrappers.
 *
 * Replaces string-based dynamic dispatch (`apiInstance[methodNameString]()`)
 * with a typed contract. Every API wrapper (Google, Tmdb, etc.) must implement
 * these methods directly, giving full compile-time safety.
 *
 * The engine dispatches tasks by `endpointName` (e.g. "searchMovie"), which is
 * routed via `search()`. Everything else (parsing, error handling, pagination)
 * is a standard typed method — no more string look-ups at runtime.
 */
export default abstract class ApiWrapper extends BaseApi {
    protected readonly apiKey: string;
    protected readonly query: string;

    constructor(apiKey: string, baseUrl: string, query: string) {
        super(baseUrl);
        this.apiKey = apiKey;
        this.query = query;
    }

    /**
     * Execute a search for the given endpoint name and page number.
     * Multi-endpoint wrappers (e.g. Tmdb) route internally by name.
     */
    abstract search(endpointName: string, page: number): Promise<AxiosResponse>;

    /**
     * Transform the raw API response into a standard `ParsedApiResponse`.
     * May perform async work (e.g. AI enrichment, image resolution).
     */
    abstract parseResponse(
        response: unknown,
        schemaMapper?: SchemaMapperEntry[],
    ): Promise<ParsedApiResponse | null>;

    /** Handle API-specific errors (e.g. TMDB status codes, Google error objects). */
    abstract handleError(error: unknown): void;

    /** Extract total page count from a raw API response. */
    abstract getTotalPages(response: unknown): number;

    /** Extract current page number from a raw API response. */
    abstract getCurrentPage(response: unknown): number;

    /** Compute or extract the next page number. Returns 0 if no next page. */
    abstract getNextPage(response: unknown): number;
}
