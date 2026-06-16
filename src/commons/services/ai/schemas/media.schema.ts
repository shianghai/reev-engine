import { z } from 'zod';

/**
 * Schema for extracted media metadata (movies, TV shows, anime).
 * Use as a reusable validation schema with `extract()`.
 */
export const MediaMetadataSchema = z.object({
    title: z.string().describe('Title of the media'),
    year: z.number().int().optional().describe('Release year'),
    type: z.enum(['movie', 'tv', 'anime', 'unknown']).describe('Media type'),
    season: z.number().int().optional().describe('Season number (TV/anime)'),
    episode: z.number().int().optional().describe('Episode number (TV/anime)'),
    imdbId: z.string().regex(/^tt\d+$/).optional().describe('IMDB ID (e.g. tt1234567)'),
    tmdbId: z.number().int().optional().describe('TMDB numeric ID'),
    genres: z.array(z.string()).optional().describe('Genre tags'),
    language: z.string().optional().describe('Primary language (ISO 639-1)'),
    overview: z.string().optional().describe('Brief plot summary'),
});

export type MediaMetadata = z.infer<typeof MediaMetadataSchema>;
