import type { PipelineStage, PipelineContext } from './types.js';
import logger from '../utils/logger.js';

/**
 * Runs an ordered list of stages over a batch of items.
 *
 * Each stage is guarded: if one throws, the failure is logged and the items are
 * passed through unchanged to the next stage. A broken enrichment step must
 * never drop a page of results.
 */
export class Pipeline {
    constructor(private readonly stages: PipelineStage[]) {}

    async run(
        items: Record<string, unknown>[],
        ctx: PipelineContext,
    ): Promise<Record<string, unknown>[]> {
        if (!Array.isArray(items) || items.length === 0) return items;

        let current = items;
        for (const stage of this.stages) {
            try {
                current = await stage.process(current, ctx);
            } catch (err) {
                logger.error(
                    { err, stage: stage.name, searchId: ctx.searchId, endpoint: ctx.endpointName },
                    'Pipeline stage failed — passing items through unchanged',
                );
            }
        }
        return current;
    }
}
