import type { PipelineStage, PipelineContext } from './types.js';
import logger from '../utils/logger.js';
import { config } from '../config.js';

/** Sentinel resolved by the deadline guard when a stage outruns its budget. */
const TIMED_OUT = Symbol('pipeline-stage-timeout');

/**
 * Resolves with the stage's result, or with {@link TIMED_OUT} after `ms`.
 *
 * The stage itself is not cancellable, so it keeps running in the background;
 * it just stops being waited on. Its items were mutated in place, so anything
 * it managed to finish before the deadline is already on them, and a late
 * rejection is absorbed by the race rather than surfacing as an unhandled one.
 */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
    let timer: NodeJS.Timeout | undefined;
    const guard = new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), ms);
    });
    return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/**
 * Runs an ordered list of stages over a batch of items.
 *
 * Two guarantees, both of which exist so a broken enrichment step can never
 * cost the caller its results:
 *
 *  - **Failure isolation.** If a stage throws, the failure is logged and the
 *    items pass through unchanged to the next stage.
 *  - **A wall-clock budget.** Stages are enrichment, not retrieval: the raw
 *    items are already complete before the first one runs. A degraded
 *    dependency (an AI provider retrying doomed calls, a slow crawl) can burn
 *    far more time than a search endpoint is willing to wait, and a caller that
 *    times out gets *nothing* — strictly worse than un-enriched results. So the
 *    run is capped: once the budget is spent, remaining stages are skipped and
 *    the items are returned as they stand.
 */
export class Pipeline {
    /** @param budgetMs Wall-clock cap for one `run`. Defaults to config. */
    constructor(
        private readonly stages: PipelineStage[],
        private readonly budgetMs: number = config.PIPELINE_BUDGET_MS,
    ) {}

    async run(
        items: Record<string, unknown>[],
        ctx: PipelineContext,
    ): Promise<Record<string, unknown>[]> {
        if (!Array.isArray(items) || items.length === 0) return items;

        // The deadline is per-run, not per-task: a paginating endpoint gets a
        // fresh budget for each page rather than one shared across all of them.
        const deadline = this.budgetMs > 0 ? Date.now() + this.budgetMs : Infinity;
        const runCtx: PipelineContext = { ...ctx, deadline };

        let current = items;
        for (const stage of this.stages) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                logger.warn(
                    { stage: stage.name, searchId: ctx.searchId, endpoint: ctx.endpointName, budgetMs: this.budgetMs },
                    'Pipeline budget exhausted — skipping remaining stages, returning items as they stand',
                );
                break;
            }

            try {
                // No finite budget → await the stage directly. `setTimeout` clamps a
                // non-32-bit delay to 1ms, so guarding an uncapped run would cap every
                // stage at a millisecond — the exact opposite of what 0 asks for.
                const result = Number.isFinite(remaining)
                    ? await withDeadline(stage.process(current, runCtx), remaining)
                    : await stage.process(current, runCtx);
                if (result === TIMED_OUT) {
                    logger.warn(
                        { stage: stage.name, searchId: ctx.searchId, endpoint: ctx.endpointName },
                        'Pipeline stage outran the budget — abandoning it and returning items as they stand',
                    );
                    break;
                }
                current = result;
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
