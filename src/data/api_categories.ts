import { config } from '../config.js';
import type { ApiCategories } from '../types/config.js';

/**
 * Trust Score Tiers
 * ─────────────────────────────────────────────────────────────────────
 * Trust scores represent how reliable a data source is on a 0-10 scale.
 *
 *   10.0  — Paid / official API with verified data
 *    9.0  — Paid API with community-sourced data (e.g. TMDB, Spotify)
 *    8.0  — AI analysis & extraction (LLM-classified from crawled pages)
 *    7.0  — Free / unpaid API with structured responses
 *    6.0  — Free API with unverified or user-generated data
 *    5.0  — Web scraping / crawled page data (no AI enrichment)
 *    3.0  — Unverified or anonymous sources
 *
 * When AI enrichment overrides the source data, the final trust score is
 * a weighted blend:  (apiTrust × 0.4) + (aiTrust × 0.6)
 */

const API_CATEGORIES: ApiCategories = [
    {
        name: 'movies',
        apiList: [
            {
                name: 'Tmdb',
                apiKey: config.TMDB_API_KEY,
                baseUrl: 'https://api.themoviedb.org/3',
                _idProps: ['title', 'id', 'category', 'source'],
                modulePath: '../wrappers/movies/tmdb/tmdb.js',
                trustScore: { source: 9.0, tier: 'paid_community' },
                endPointNames: ['searchMovie', 'searchTvShow', 'searchPeople'],
                schemaMapper: [
                    { image_url: 'poster_path' },
                    { is_adult: 'adult' },
                    { description: 'overview' },
                    { release_date: 'release_date' },
                    { genres: 'genre_ids' },
                    { id: 'id' },
                    { media_type: 'media_type' },
                    { title: 'title' },
                    { rating_count: 'vote_count' },
                    { has_video: 'video' },
                    { language: 'original_language' },
                    { rating: 'vote_average' },
                ],
            },
        ],
    },
    {
        name: 'Google',
        apiList: [
            {
                name: 'Google Search',
                apiKey: config.GOOGLE_API_KEY,
                baseUrl: 'https://customsearch.googleapis.com/',
                modulePath: '../wrappers/google/google.js',
                trustScore: { source: 7.0, aiEnriched: 8.0, tier: 'free_structured' },
                _idProps: ['title', 'url', 'source'],
                endPointNames: ['searchGoogle'],
                schemaMapper: [
                    { image_url: ['pagemap', 'cse_image', 'src'] },
                    { description: 'snippet' },
                    { title: 'title' },
                    { has_video: 'video' },
                    { thumbnail_url: ['pagemap', 'cse_thumbnail', 'src'] },
                    { video_url: ['videoobject', 'url'] },
                    { display_url: 'displayLink' },
                    { url: 'link' },
                ],
            },
        ],
    },
];

export default API_CATEGORIES;
