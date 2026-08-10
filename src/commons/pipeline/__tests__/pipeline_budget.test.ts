import { describe, it, expect } from 'vitest';
import { Pipeline } from '../pipeline.js';
import type { PipelineStage, PipelineContext } from '../types.js';

function ctx(): PipelineContext {
    return {
        searchId: 's1',
        apiName: 'google',
        endpointName: 'searchGoogle',
        query: 'bars in acworth',
        behaviorType: 'ai_enriched',
        category: 'inferenced',
        schemaMapper: [],
        aiEnabled: true,
    };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A stage that hangs far longer than any budget — the dead-AI-provider case. */
const hangingStage: PipelineStage = {
    name: 'hangs',
    async process(items) {
        await sleep(5_000);
        for (const item of items) item['enriched'] = true;
        return items;
    },
};

const throwingStage: PipelineStage = {
    name: 'throws',
    async process() {
        throw new Error('provider exploded');
    },
};

const markerStage = (key: string): PipelineStage => ({
    name: key,
    async process(items) {
        for (const item of items) item[key] = true;
        return items;
    },
});

describe('Pipeline budget', () => {
    it('returns the raw items when a stage outruns the budget', async () => {
        const pipeline = new Pipeline([hangingStage], 50);
        const started = Date.now();

        const out = await pipeline.run([{ title: 'Casa Amigos' }], ctx());

        expect(Date.now() - started).toBeLessThan(1_000);
        expect(out).toHaveLength(1);
        expect(out[0]!['title']).toBe('Casa Amigos');
        expect(out[0]!['enriched']).toBeUndefined();
    });

    it('skips stages queued behind an exhausted budget rather than dropping items', async () => {
        const pipeline = new Pipeline([hangingStage, markerStage('later')], 50);

        const out = await pipeline.run([{ title: 'Casa Amigos' }], ctx());

        expect(out).toHaveLength(1);
        expect(out[0]!['later']).toBeUndefined();
    });

    it('keeps the work stages completed before the budget ran out', async () => {
        const pipeline = new Pipeline([markerStage('first'), hangingStage], 100);

        const out = await pipeline.run([{ title: 'Casa Amigos' }], ctx());

        expect(out[0]!['first']).toBe(true);
        expect(out[0]!['enriched']).toBeUndefined();
    });

    it('passes items through a throwing stage and keeps running the rest', async () => {
        const pipeline = new Pipeline([throwingStage, markerStage('after')], 5_000);

        const out = await pipeline.run([{ title: 'Casa Amigos' }], ctx());

        expect(out).toHaveLength(1);
        expect(out[0]!['after']).toBe(true);
    });

    it('exposes the run deadline to stages', async () => {
        let seen: number | undefined;
        const probe: PipelineStage = {
            name: 'probe',
            async process(items, c) {
                seen = c.deadline;
                return items;
            },
        };

        await new Pipeline([probe], 1_000).run([{}], ctx());

        expect(seen).toBeGreaterThan(Date.now());
    });

    it('treats a zero budget as "no cap" rather than "no enrichment"', async () => {
        // Regression: an infinite deadline used to reach setTimeout, which clamps
        // any non-32-bit delay to 1ms — capping every stage at a millisecond.
        const slowButFine: PipelineStage = {
            name: 'slow',
            async process(items) {
                await sleep(30);
                for (const item of items) item['ran'] = true;
                return items;
            },
        };
        const out = await new Pipeline([slowButFine], 0).run([{}], ctx());
        expect(out[0]!['ran']).toBe(true);
    });
});
