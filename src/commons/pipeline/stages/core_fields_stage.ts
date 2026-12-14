/**
 * Core-fields stage: resolves the four source-agnostic entity fields —
 * `name`, `description`, `imageUrl`, `url`.
 *
 * Each plugin's `schemaMapper` names its fields however it likes: golly has no
 * `description` at all, TMDB's movie endpoint maps `description: overview` while
 * its people endpoint maps `description: known_for_department`. A UI cannot
 * render "an item" without a per-source special case. This stage collapses that
 * variation into four columns that every entity carries, whatever produced it.
 *
 * Pure field resolution over data already in memory — no I/O, no AI, negligible
 * cost — and deliberately synchronous: `description` / `imageUrl` / `url` are
 * what the response renders, so they cannot be deferred to a background pass.
 *
 * `name` is resolved by {@link nameExtractionStage}, which owns the harder
 * problem (including an AI fallback); this stage only fills the gap when that
 * one found nothing.
 */

import type { PipelineStage, PipelineContext } from '../types.js';
import { PIPELINE_FIELDS } from '../types.js';
import { resolvePath, cleanString } from '../util.js';

/**
 * Conventional aliases per core field, tried against the mapped output and then
 * against the bare item. Ordered by how specific each name is.
 */
const FIELD_ALIASES: Record<'description' | 'imageUrl' | 'url', string[]> = {
    description: ['description', 'overview', 'snippet', 'summary', 'abstract', 'excerpt'],
    imageUrl: ['image_url', 'imageUrl', 'poster_path', 'thumbnail_url', 'thumbnailUrl', 'image', 'profile_path'],
    url: ['url', 'link', 'product_url', 'productUrl', 'permalink', 'display_url', 'displayUrl'],
};

/** The `schemaMapper` key each core field is conventionally mapped under. */
const MAPPER_KEY: Record<'description' | 'imageUrl' | 'url', string> = {
    description: 'description',
    imageUrl: 'image_url',
    url: 'url',
};

type CoreField = 'description' | 'imageUrl' | 'url';

/** Finds the `schemaMapper` entry targeting `key` and resolves it against the item. */
function fromMapper(
    item: Record<string, unknown>,
    ctx: PipelineContext,
    key: string,
): string | undefined {
    for (const entry of ctx.schemaMapper ?? []) {
        if (entry && Object.prototype.hasOwnProperty.call(entry, key)) {
            const resolved = cleanString(resolvePath(item, entry[key] as string | string[]));
            if (resolved) return resolved;
        }
    }
    return undefined;
}

/**
 * The resolution ladder from the plan — per item, per field, first hit wins:
 *
 *   1. `_extractedData.<field>`  — AI extraction output (ai_enriched sources)
 *   2. the endpoint's `schemaMapper` mapping for the conventional key
 *   3. conventional aliases on the mapped output
 *   4. bare item fields of the same names — covers custom transformers
 *      (`preserveItemShape`, e.g. golly), which bypass `schemaMapper` entirely
 */
function resolveField(
    item: Record<string, unknown>,
    ctx: PipelineContext,
    field: CoreField,
): string | undefined {
    const extracted = (item['_extractedData'] ?? {}) as Record<string, unknown>;

    // 1. AI extraction output.
    for (const alias of FIELD_ALIASES[field]) {
        const v = cleanString(extracted[alias]);
        if (v) return v;
    }

    // 2. The manifest's conventional mapping.
    const mapped = fromMapper(item, ctx, MAPPER_KEY[field]);
    if (mapped) return mapped;

    // 3 & 4. Conventional aliases, on the mapped output and the bare item.
    // A transformer-shaped item (golly) presents its final field names here,
    // which is why the bare-item rung exists at all.
    for (const alias of FIELD_ALIASES[field]) {
        const v = cleanString(item[alias]);
        if (v) return v;
    }

    return undefined;
}

export const coreFieldsStage: PipelineStage = {
    name: 'core-fields',

    async process(items, ctx) {
        for (const item of items) {
            const description = resolveField(item, ctx, 'description');
            if (description) item[PIPELINE_FIELDS.description] = description;

            const imageUrl = resolveField(item, ctx, 'imageUrl');
            if (imageUrl) item[PIPELINE_FIELDS.imageUrl] = imageUrl;

            const url = resolveField(item, ctx, 'url');
            if (url) item[PIPELINE_FIELDS.url] = url;

            // `name` is owned by extract-name, which runs first and has its own
            // AI fallback. Only fill in when it resolved nothing at all.
            if (cleanString(item[PIPELINE_FIELDS.name]) === undefined) {
                const extracted = (item['_extractedData'] ?? {}) as Record<string, unknown>;
                const fallback =
                    cleanString(extracted['name'])
                    ?? cleanString(extracted['title'])
                    ?? cleanString(item['name'])
                    ?? cleanString(item['title'])
                    ?? cleanString(item['full_name']);
                if (fallback) item[PIPELINE_FIELDS.name] = fallback;
            }
        }

        return items;
    },
};
