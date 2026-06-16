import { z } from 'zod';

/**
 * Schema for extracted streaming/watch sources.
 * Use as a reusable validation schema with `extract()`.
 */
export const StreamingSourceSchema = z.object({
    sources: z.array(
        z.object({
            name: z.string().describe('Name of the streaming platform or site'),
            url: z.string().url().describe('Direct URL to watch/stream'),
            quality: z.enum(['CAM', 'TS', 'HD', 'FHD', '4K']).optional().describe('Video quality'),
            format: z.string().optional().describe('Stream format (e.g., HLS, MP4, DASH)'),
            requiresAds: z.boolean().optional().describe('Whether the source requires ad interaction'),
            confidence: z.number().min(0).max(1).describe('Confidence score for this source (0–1)'),
        }),
    ).describe('List of identified streaming sources'),
});

export type StreamingSource = z.infer<typeof StreamingSourceSchema>;
