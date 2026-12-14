import { z } from 'zod';
import type { PipelineStage } from '../types.js';
import { PIPELINE_FIELDS } from '../types.js';
import { cleanString, budgetExhausted } from '../util.js';
import { extract } from '../../services/ai/index.js';
import logger from '../../utils/logger.js';

/** Confidence below which an AI classification is flagged for review (per the dialog). */
const REVIEW_THRESHOLD = 0.8;

const ClassifySchema = z.object({
    subcategory: z.string().min(1),
    confidence: z.number().min(0).max(1),
});

/**
 * Top-level entity type vocabulary (from the expert dialog). Kept coarse — the
 * model returns a concise `subcategory` under whatever base category the item
 * already has, and a confidence.
 */
const TYPE_VOCABULARY = [
    'Person', 'Organization', 'Product', 'Service', 'Place', 'Event', 'Media',
    'Animal', 'Plant', 'Software', 'Vehicle', 'Food', 'Drink', 'Other',
].join(', ');

function classifyInstruction(category: string): string {
    return [
        'Classify the entity named below into a concise subcategory (a short noun phrase,',
        'e.g. "Smartphone", "Movie", "Football Player", "Restaurant").',
        `Its base category is "${category}". Top-level types for reference: ${TYPE_VOCABULARY}.`,
        'Return JSON: { "subcategory": string, "confidence": number between 0 and 1 }.',
    ].join(' ');
}

function entityName(item: Record<string, unknown>): string | undefined {
    const extracted = (item['_extractedData'] ?? {}) as Record<string, unknown>;
    return (
        cleanString(item[PIPELINE_FIELDS.name]) ??
        cleanString(extracted['name']) ??
        cleanString(extracted['title']) ??
        cleanString(item['name']) ??
        cleanString(item['title'])
    );
}

/**
 * Extract-type stage: sets `_subcategory`, `_confidence`, `_status`.
 *
 * - **non-ai (standard) sources:** subcategory comes from the per-endpoint
 *   config (`ctx.subcategory`); status is "ok" and confidence is left UNSET.
 *   No LLM call, so there is no extraction confidence to report — the quality
 *   scorer renormalises around the missing factor rather than treating a
 *   deterministic record as maximally AI-confident.
 *   (Name/category AI fallback for these lives in the name stage.)
 * - **ai_enriched sources:** one cheap, cached AI classification per item from
 *   the entity name → `{ subcategory, confidence }`. Confidence below the review
 *   threshold marks the item `needs_review`.
 */
export const typeExtractionStage: PipelineStage = {
    name: 'extract-type',

    async process(items, ctx) {
        if (ctx.behaviorType !== 'ai_enriched') {
            for (const item of items) {
                if (ctx.subcategory) item[PIPELINE_FIELDS.subcategory] = ctx.subcategory;
                item[PIPELINE_FIELDS.status] = 'ok';
            }
            return items;
        }

        // ai_enriched: classify each item from its name. An unclassified item is
        // marked `unknown` and keeps all of its data — never dropped.
        for (const [i, item] of items.entries()) {
            if (budgetExhausted(ctx)) {
                logger.warn(
                    { searchId: ctx.searchId, remaining: items.length - i },
                    'extract-type: budget spent — remaining items are left unclassified',
                );
                for (const rest of items.slice(i)) rest[PIPELINE_FIELDS.status] = 'unknown';
                break;
            }

            // canonical-name may already have classified this item: on
            // ai_enriched sources its batched call returns the subcategory
            // alongside the canonical name, so re-asking here would be a second
            // LLM call for an answer we already have.
            if (item[PIPELINE_FIELDS.subcategory] !== undefined
                && item[PIPELINE_FIELDS.confidence] !== undefined) {
                continue;
            }

            const name = entityName(item);
            if (!name) {
                item[PIPELINE_FIELDS.status] = 'unknown';
                continue;
            }
            if (!ctx.aiEnabled) {
                item[PIPELINE_FIELDS.status] = 'unknown';
                continue;
            }

            const category = cleanString(item['_classifiedCategory']) ?? ctx.category;
            try {
                const res = await extract({
                    instruction: classifyInstruction(category),
                    content: name,
                    schema: ClassifySchema,
                });
                if (res) {
                    item[PIPELINE_FIELDS.subcategory] = res.subcategory;
                    item[PIPELINE_FIELDS.confidence] = res.confidence;
                    item[PIPELINE_FIELDS.status] = res.confidence < REVIEW_THRESHOLD ? 'needs_review' : 'ok';
                } else {
                    item[PIPELINE_FIELDS.status] = 'unknown';
                }
            } catch (err) {
                logger.debug({ err, searchId: ctx.searchId }, 'extract-type: AI classification failed');
                item[PIPELINE_FIELDS.status] = 'unknown';
            }
        }

        return items;
    },
};
