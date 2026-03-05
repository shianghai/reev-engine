import ApiWrapper from '../../../classes/api_wrapper.js';
import logger from '../../../utils/logger.js';
import type { AxiosResponse } from 'axios';
import type { SchemaMapperEntry } from '../../../types/config.js';
import type { ParsedApiResponse } from '../../../types/engine.js';
import type { TmdbSearchResponse, TmdbGenre } from '../../../types/wrappers.js';

/**
 * TMDB API wrapper — extends ApiWrapper for movie/tv/people search.
 */
export default class Tmdb extends ApiWrapper {
    private genreCache: Record<number, string> | null = null;

    constructor(apiKey: string, baseUrl: string, query: string) {
        super(apiKey, baseUrl, query);
    }

    // ─── ApiWrapper contract ─────────────────────────────────────────────

    async search(endpointName: string, page: number): Promise<AxiosResponse> {
        switch (endpointName) {
            case 'searchMovie':  return this.searchMovie(page);
            case 'searchTvShow': return this.searchTvShow(page);
            case 'searchPeople': return this.searchPeople(page);
            default: throw new Error(`Tmdb: unknown endpoint "${endpointName}"`);
        }
    }

    async parseResponse(
        response: unknown,
        schemaMapper?: SchemaMapperEntry[],
    ): Promise<ParsedApiResponse | null> {
        return this.parseTmdbResponse(response as TmdbSearchResponse, schemaMapper || []);
    }

    handleError(error: unknown): void {
        this.handleTmdbError(error as { status_code?: number; status_message?: string });
    }

    getTotalPages(response: unknown): number {
        return this._getTotalPages(response as TmdbSearchResponse);
    }

    getCurrentPage(response: unknown): number {
        return this._getCurrentPage(response as TmdbSearchResponse);
    }

    getNextPage(response: unknown): number {
        return this._getNextPage(response as TmdbSearchResponse);
    }

    // ─── Internal search methods ─────────────────────────────────────────

    private async searchMovie(page: number): Promise<AxiosResponse> {
        const q = encodeURIComponent(this.query);
        const url = `/search/movie?api_key=${this.apiKey}&language=en-US&query=${q}&page=${page}&include_adult=true`;
        return super.makeRequest(url);
    }

    private async searchPeople(page: number): Promise<AxiosResponse> {
        const q = encodeURIComponent(this.query);
        const url = `/search/people?api_key=${this.apiKey}&language=en-US&query=${q}&page=${page}&include_adult=false`;
        return super.makeRequest(url);
    }

    private async searchTvShow(page: number): Promise<AxiosResponse> {
        const q = encodeURIComponent(this.query);
        const url = `/search/tv?api_key=${this.apiKey}&language=en-US&query=${q}&page=${page}&include_adult=false`;
        return super.makeRequest(url);
    }

    async getMovieRating(movieId: number): Promise<AxiosResponse> {
        const url = `/movie/${movieId}/reviews?api_key=${this.apiKey}&language=en-US&page=1`;
        return super.makeRequest(url);
    }

    async getMovieGenres(): Promise<TmdbGenre[]> {
        const url = `/genre/movie/list?api_key=${this.apiKey}&language=en-US`;
        const response = await super.makeRequest(url);
        return (response.data as { genres: TmdbGenre[] }).genres;
    }

    // ─── Internal error handler ──────────────────────────────────────────

    private handleTmdbError(error: { status_code?: number; status_message?: string }): void {
        logger.error({ error }, 'TMDB API Error');
        if (!error.status_code) return;

        switch (error.status_code) {
            case 7:
                logger.error(`Tmdb api error: ${error.status_message}`);
                break;
            case 34:
                logger.error(`Tmdb api error: ${error.status_message}`);
                break;
            case 22:
                logger.error(`Tmdb Api Error: ${error.status_message}`);
                break;
            default:
                logger.error({ error }, 'Tmdb Api Error');
                break;
        }
    }

    // ─── Internal response parsing ──────────────────────────────────────

    private async parseTmdbResponse(
        response: TmdbSearchResponse,
        _schemaMapper: SchemaMapperEntry[],
    ): Promise<ParsedApiResponse | null> {
        if (!response.results || response.results.length === 0) return null;

        // Enrich each result with full image URL and genre names,
        // but do NOT run schema mapping here — that happens in buildReevItem.
        const result = await Promise.all(
            response.results.map(async (item) => {
                const resultObj = item as unknown as Record<string, unknown>;
                // Prepend base image url to poster_path (raw TMDB field)
                const posterPath = resultObj['poster_path'] as string | undefined;
                resultObj['poster_path'] = posterPath
                    ? 'https://image.tmdb.org/t/p/original' + posterPath
                    : null;

                // Resolve genre IDs to genre names (raw TMDB field: genre_ids)
                const genreIds = resultObj['genre_ids'] as number[] | undefined;
                if (genreIds && genreIds.length > 0) {
                    if (!this.genreCache) {
                        const genres = await this.getMovieGenres();
                        this.genreCache = genres.reduce<Record<number, string>>((acc, curr) => {
                            acc[curr.id] = curr.name;
                            return acc;
                        }, {});
                    }
                    const genreMap = this.genreCache;
                    resultObj['genre_ids'] = genreIds.map((id) => genreMap[id]);
                }
                return resultObj;
            }),
        );

        return {
            results: result,
            currentPage: response.page,
            totalPages: this._getTotalPages(response),
        };
    }

    // ─── Internal pagination ─────────────────────────────────────────────

    private _getCurrentPage(response: TmdbSearchResponse): number {
        return response ? response.page : 0;
    }

    private _getTotalPages(response: TmdbSearchResponse): number {
        return response ? response.total_pages : 5;
    }

    private _getNextPage(response: TmdbSearchResponse): number {
        return response.results.length > 0 ? response.page + 1 : 0;
    }
}
