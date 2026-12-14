/**
 * Canonical-name stage: turns a display name into an identity.
 *
 * `canonicalName` has existed on the schema since the beginning and nothing has
 * ever populated it — `reserved_fields_stage` hard-defaults it to `null`. This
 * stage fills it, plus `aliases` and the `canonicalKey` that identity matching
 * groups on.
 *
 * Two passes:
 *
 *  1. **Deterministic** ({@link normalizeName}) — pure string rules, runs on
 *     every item on every path, costs microseconds. Most items finish here.
 *  2. **AI**, only for what pass 1 flags `needsAi`, only while the *sync* budget
 *     holds. One batched call per page rather than one per item, and on
 *     ai_enriched sources that same call also returns the subcategory — so it
 *     REPLACES extract-type's per-item call rather than adding a third
 *     consumer of the pipeline budget.
 *
 * Runs before extract-type deliberately: classification works far better from a
 * clean entity name than from a marketing headline.
 *
 * Whatever happens, the raw name survives in `aliases`. Normalisation only ever
 * deprioritises a name; it never loses one.
 */

import { z } from 'zod';
import type { PipelineStage } from '../types.js';
import { PIPELINE_FIELDS } from '../types.js';
import { budgetExhausted, cleanString } from '../util.js';
import { normalizeName } from '../../entity/normalize_name.js';
import { normaliseKey } from '../../quality/consensus.js';
import { extract } from '../../services/ai/extract.js';
import { config } from '../../config.js';
import logger from '../../utils/logger.js';

const BatchItemSchema = z.object({
    index: z.number().int(),
    canonicalName: z.string().min(1),
    aliases: z.array(z.string()).default([]),
    confidence: z.number().min(0).max(1),
    subcategory: z.string().optional(),
    subcategoryConfidence: z.number().min(0).max(1).optional(),
});

const BatchSchema = z.object({ items: z.array(BatchItemSchema) });

/** Confidence below which an AI classification is flagged for review. Mirrors extract-type. */
const SUBCATEGORY_REVIEW_THRESHOLD = 0.8;

const TYPE_VOCABULARY = [
    'Person', 'Organization', 'Product', 'Service', 'Place', 'Event', 'Media',
    'Animal', 'Plant', 'Software', 'Vehicle', 'Food', 'Drink', 'Other',
].join(', ');

function instruction(withSubcategory: boolean, category: string): string {
    const base = [
        'For each numbered title below, return the shortest complete proper name a person',
        'would search for — the entity itself, stripped of site names, marketing copy and',
        'calls to action. Also list any other names for the same entity present in the title.',
        'Keep a year in parentheses when present: it disambiguates.',
    ];
    if (withSubcategory) {
        base.push(
            `Additionally classify each entity into a concise subcategory (a short noun phrase,`,
            `e.g. "Smartphone", "Movie", "Football Player"). Its base category is "${category}".`,
            `Top-level types for reference: ${TYPE_VOCABULARY}.`,
        );
        base.push(
            'Respond as JSON: { "items": [{ "index": number, "canonicalName": string,',
            '"aliases": string[], "confidence": number, "subcategory": string,',
            '"subcategoryConfidence": number }] }.',
        );
    } else {
        base.push(
            'Respond as JSON: { "items": [{ "index": number, "canonicalName": string,',
            '"aliases": string[], "confidence": number }] }.',
        );
    }
    base.push('Return one object per numbered input, using the same index.');
    return base.join(' ');
}

/** The raw display name this stage is canonicalising. */
function rawName(item: Record<string, unknown>): string | undefined {
    const extracted = (item['_extractedData'] ?? {}) as Record<string, unknown>;
    return (
        cleanString(item[PIPELINE_FIELDS.name])
        ?? cleanString(extracted['name'])
        ?? cleanString(extracted['title'])
        ?? cleanString(item['name'])
        ?? cleanString(item['title'])
    );
}

/** The item's own host, which lets the normalizer recognise the site's own name. */
function itemHost(item: Record<string, unknown>): string | undefined {
    return (
        cleanString(item['displayLink'])
        ?? cleanString(item['display_url'])
        ?? cleanString(item[PIPELINE_FIELDS.url])
        ?? cleanString(item['url'])
        ?? cleanString(item['link'])
    );
}

/** Merges names into `_aliases`, deduped case-insensitively, excluding the canonical one. */
function addAliases(item: Record<string, unknown>, canonical: string, candidates: unknown[]): void {
    const existing = Array.isArray(item[PIPELINE_FIELDS.aliases])
        ? (item[PIPELINE_FIELDS.aliases] as unknown[])
        : [];
    const seen = new Set<string>([normaliseKey(canonical)]);
    const out: string[] = [];
    for (const candidate of [...existing, ...candidates]) {
        const value = cleanString(candidate);
        if (!value) continue;
        const key = normaliseKey(value);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(value);
    }
    item[PIPELINE_FIELDS.aliases] = out;
}

/** Applies a resolved canonical name and its confidence to one item. */
function applyCanonical(
    item: Record<string, unknown>,
    canonical: string,
    confidence: number,
    extraAliases: unknown[] = [],
): void {
    item[PIPELINE_FIELDS.canonicalName] = canonical;
    item[PIPELINE_FIELDS.canonicalKey] = normaliseKey(canonical);
    item[PIPELINE_FIELDS.canonicalConfidence] = confidence;
    addAliases(item, canonical, extraAliases);

    // A name we do not trust makes the whole record worth a human glance — but
    // only ever downgrade: a stage that already found a real problem wins.
    if (confidence < config.CANONICAL_REVIEW_THRESHOLD && item[PIPELINE_FIELDS.status] === 'ok') {
        item[PIPELINE_FIELDS.status] = 'needs_review';
    }
}

export const canonicalNameStage: PipelineStage = {
    name: 'canonical-name',

    async process(items, ctx) {
        // ── Pass 1: deterministic, every item ──
        const needsAi: Array<{ item: Record<string, unknown>; raw: string }> = [];

        for (const item of items) {
            const raw = rawName(item);
            if (!raw) continue;

            const host = itemHost(item);
            const result = normalizeName(raw, host !== undefined ? { host } : {});
            if (!result) continue;

            applyCanonical(item, result.canonicalName, result.confidence, [raw]);
            if (result.needsAi) needsAi.push({ item, raw });
        }

        if (!config.CANONICAL_AI_ENABLED || !ctx.aiEnabled || needsAi.length === 0) return items;

        // ── Pass 2: one batched AI call per chunk, inside the SYNC budget ──
        //
        // Canonicalisation is enrichment, not retrieval: the items are already
        // complete and renderable. Anything that does not fit inside the sync
        // budget keeps its deterministic name and its `needs_review` flag rather
        // than holding the caller's response open for the full pipeline budget.
        const syncDeadline = Date.now() + config.PIPELINE_SYNC_BUDGET_MS;
        const withSubcategory = ctx.behaviorType === 'ai_enriched';
        const batchSize = Math.max(1, config.CANONICAL_AI_BATCH);

        for (let offset = 0; offset < needsAi.length; offset += batchSize) {
            if (budgetExhausted(ctx) || Date.now() >= syncDeadline) {
                logger.debug(
                    { searchId: ctx.searchId, remaining: needsAi.length - offset },
                    'canonical-name: sync budget spent — remaining items keep their deterministic name',
                );
                break;
            }

            const chunk = needsAi.slice(offset, offset + batchSize);
            const content = chunk.map((entry, i) => `${i}. ${entry.raw}`).join('\n');

            try {
                const res = await extract({
                    instruction: instruction(withSubcategory, ctx.category),
                    content,
                    schema: BatchSchema,
                });
                if (!res) continue;

                for (const resolved of res.items) {
                    // An out-of-range index is ignored, never guessed at — a
                    // mis-indexed result would rename the wrong entity.
                    const entry = chunk[resolved.index];
                    if (!entry) continue;

                    const canonical = cleanString(resolved.canonicalName);
                    if (!canonical) continue;

                    applyCanonical(entry.item, canonical, resolved.confidence, [
                        entry.raw,
                        ...resolved.aliases,
                    ]);

                    // The merged classification. Only for ai_enriched sources:
                    // on a standard source `_confidence` must stay undefined, or
                    // a fabricated factor dominates the accuracy blend.
                    if (withSubcategory && resolved.subcategory) {
                        const subConfidence = resolved.subcategoryConfidence ?? resolved.confidence;
                        entry.item[PIPELINE_FIELDS.subcategory] = resolved.subcategory;
                        entry.item[PIPELINE_FIELDS.confidence] = subConfidence;
                        if (subConfidence < SUBCATEGORY_REVIEW_THRESHOLD) {
                            entry.item[PIPELINE_FIELDS.status] = 'needs_review';
                        }
                    }
                }
            } catch (err) {
                logger.debug({ err, searchId: ctx.searchId }, 'canonical-name: AI batch failed');
            }
        }

        return items;
    },
};
