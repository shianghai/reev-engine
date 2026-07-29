import { describe, it, expect } from 'vitest';
import { nameExtractionStage } from '../name_extraction_stage.js';
import { typeExtractionStage } from '../type_extraction_stage.js';
import { reservedFieldsStage } from '../reserved_fields_stage.js';
import { buildDefaultPipeline } from '../../default_pipeline.js';
import { PIPELINE_FIELDS, type PipelineContext } from '../../types.js';

/** Non-ai context with AI disabled — the deterministic path, no LLM calls. */
function ctx(overrides: Partial<PipelineContext> = {}): PipelineContext {
    return {
        searchId: 's1',
        apiName: 'tmdb',
        endpointName: 'searchMovie',
        query: 'avatar',
        behaviorType: 'standard',
        category: 'movie',
        subcategory: 'Movie',
        schemaMapper: [{ name: 'title' }],
        nameMapping: 'title',
        aiEnabled: false,
        ...overrides,
    };
}

const get = (item: Record<string, unknown>, key: keyof typeof PIPELINE_FIELDS): unknown =>
    item[PIPELINE_FIELDS[key]];

describe('nameExtractionStage (deterministic)', () => {
    it('resolves name from the schemaMapper name mapping', async () => {
        const items = [{ title: 'Avatar' }];
        await nameExtractionStage.process(items, ctx());
        expect(get(items[0]!, 'name')).toBe('Avatar');
    });

    it('prefers AI-extracted name/title over the raw mapping', async () => {
        const items = [{ title: 'raw title', _extractedData: { name: 'Extracted Name' } }];
        await nameExtractionStage.process(items, ctx());
        expect(get(items[0]!, 'name')).toBe('Extracted Name');
    });

    it('falls back through common fields when no mapping matches', async () => {
        const items = [{ full_name: 'John Doe' }];
        await nameExtractionStage.process(items, ctx({ nameMapping: undefined }));
        expect(get(items[0]!, 'name')).toBe('John Doe');
    });

    it('leaves name unset when nothing resolves and AI is disabled', async () => {
        const items = [{ foo: 'bar' }];
        await nameExtractionStage.process(items, ctx({ nameMapping: undefined, aiEnabled: false }));
        expect(get(items[0]!, 'name')).toBeUndefined();
    });

    it('trims whitespace', async () => {
        const items = [{ title: '  Spaced  ' }];
        await nameExtractionStage.process(items, ctx());
        expect(get(items[0]!, 'name')).toBe('Spaced');
    });
});

describe('typeExtractionStage (non-ai)', () => {
    it('sets configured subcategory, full confidence, and ok status without any LLM call', async () => {
        const items = [{}];
        await typeExtractionStage.process(items, ctx());
        expect(get(items[0]!, 'subcategory')).toBe('Movie');
        expect(get(items[0]!, 'confidence')).toBe(1);
        expect(get(items[0]!, 'status')).toBe('ok');
    });

    it('omits subcategory when the endpoint does not configure one', async () => {
        const items = [{}];
        await typeExtractionStage.process(items, ctx({ subcategory: undefined }));
        expect(get(items[0]!, 'subcategory')).toBeUndefined();
        expect(get(items[0]!, 'status')).toBe('ok');
    });
});

describe('reservedFieldsStage', () => {
    it('defaults the reserved knowledge-graph fields', async () => {
        const items = [{}];
        await reservedFieldsStage.process(items, ctx());
        expect(get(items[0]!, 'relationships')).toEqual([]);
        expect(get(items[0]!, 'aliases')).toEqual([]);
        expect(get(items[0]!, 'canonicalName')).toBeNull();
    });
});

describe('default pipeline (non-ai, AI disabled)', () => {
    it('extracts name + type and defaults KG fields end-to-end', async () => {
        const pipeline = buildDefaultPipeline();
        const out = await pipeline.run([{ title: 'Avatar' }], ctx());
        const item = out[0]!;
        expect(get(item, 'name')).toBe('Avatar');
        expect(get(item, 'subcategory')).toBe('Movie');
        expect(get(item, 'confidence')).toBe(1);
        expect(get(item, 'status')).toBe('ok');
        expect(get(item, 'relationships')).toEqual([]);
        expect(get(item, 'aliases')).toEqual([]);
        expect(get(item, 'canonicalName')).toBeNull();
    });

    it('returns an empty batch unchanged', async () => {
        const pipeline = buildDefaultPipeline();
        const out = await pipeline.run([], ctx());
        expect(out).toEqual([]);
    });
});
