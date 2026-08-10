import { z } from 'zod';
import type { PipelineStage, PipelineContext } from '../types.js';
import { PIPELINE_FIELDS } from '../types.js';
import { resolvePath, cleanString, itemTextContent, budgetExhausted } from '../util.js';
import { extract } from '../../services/ai/index.js';
import logger from '../../utils/logger.js';

const NameSchema = z.object({ name: z.string().min(1) });

const NAME_INSTRUCTION = [
    'Extract the single primary entity name that this search result is about.',
    'Return the shortest complete proper name a person would search for',
    '(e.g. "iPhone 17 Pro Max", "Avatar", "Cristiano Ronaldo"), not a sentence.',
    'Respond as JSON: { "name": string }.',
].join(' ');

/**
 * Resolves an item's display name deterministically:
 *   1. AI-extracted fields (`_extractedData.name` / `.title`) for ai_enriched items,
 *   2. the manifest `schemaMapper` "name" mapping (non-ai items),
 *   3. common fallback fields (`name`, `title`, `full_name`).
 */
function deterministicName(item: Record<string, unknown>, ctx: PipelineContext): string | undefined {
    const extracted = (item['_extractedData'] ?? {}) as Record<string, unknown>;
    const fromExtracted = cleanString(extracted['name']) ?? cleanString(extracted['title']);
    if (fromExtracted) return fromExtracted;

    if (ctx.nameMapping) {
        const mapped = cleanString(resolvePath(item, ctx.nameMapping));
        if (mapped) return mapped;
    }

    for (const field of ['name', 'title', 'full_name']) {
        const v = cleanString(item[field]);
        if (v) return v;
    }
    return undefined;
}

/**
 * Extract-name stage: sets `_name` on each item. Deterministic first (config /
 * mapped / common fields); AI is used only as a fallback for items where no
 * name could be resolved AND an AI key is configured.
 */
export const nameExtractionStage: PipelineStage = {
    name: 'extract-name',

    async process(items, ctx) {
        const needsAi: Record<string, unknown>[] = [];

        for (const item of items) {
            const name = deterministicName(item, ctx);
            if (name) {
                item[PIPELINE_FIELDS.name] = name;
            } else {
                needsAi.push(item);
            }
        }

        if (!ctx.aiEnabled || needsAi.length === 0) return items;

        // AI fallback — cheap, cached via extract(); one item at a time so a
        // single failure doesn't lose the batch. Items left unnamed keep every
        // other field they arrived with, so stopping at the deadline costs a
        // display name, not a result.
        for (const [i, item] of needsAi.entries()) {
            if (budgetExhausted(ctx)) {
                logger.warn(
                    { searchId: ctx.searchId, remaining: needsAi.length - i },
                    'extract-name: budget spent — remaining items keep their raw fields without a name',
                );
                break;
            }
            const content = itemTextContent(item);
            if (!content) continue;
            try {
                const res = await extract({ instruction: NAME_INSTRUCTION, content, schema: NameSchema });
                const name = cleanString(res?.name);
                if (name) item[PIPELINE_FIELDS.name] = name;
            } catch (err) {
                logger.debug({ err, searchId: ctx.searchId }, 'extract-name: AI fallback failed');
            }
        }

        return items;
    },
};
