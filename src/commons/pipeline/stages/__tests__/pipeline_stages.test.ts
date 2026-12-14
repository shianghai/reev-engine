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
    it('sets configured subcategory and ok status without any LLM call', async () => {
        const items = [{}];
        await typeExtractionStage.process(items, ctx());
        expect(get(items[0]!, 'subcategory')).toBe('Movie');
        expect(get(items[0]!, 'status')).toBe('ok');
    });

    it('leaves confidence UNSET — no extraction ran, so there is none to report', async () => {
        // This used to be hard-coded to 1, which made every deterministic record
        // look maximally AI-confident and let a fabricated factor dominate the
        // accuracy blend. Absent means "not applicable"; the quality scorer
        // renormalises around it.
        const items = [{}];
        await typeExtractionStage.process(items, ctx());
        expect(get(items[0]!, 'confidence')).toBeUndefined();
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
        expect(get(item, 'confidence')).toBeUndefined();
        expect(get(item, 'status')).toBe('ok');
        expect(get(item, 'relationships')).toEqual([]);
        // `canonicalName` used to be hard-defaulted to null by reserved-fields.
        // canonical-name now populates it deterministically — no AI needed for a
        // name that arrives clean — and the raw name is not repeated in
        // `aliases` because it is identical to the canonical one.
        expect(get(item, 'canonicalName')).toBe('Avatar');
        expect(get(item, 'canonicalKey')).toBe('avatar');
        expect(get(item, 'canonicalConfidence')).toBe(1);
        expect(get(item, 'aliases')).toEqual([]);
    });

    it('resolves the core entity fields from the schemaMapper', async () => {
        const pipeline = buildDefaultPipeline();
        const out = await pipeline.run([{
            title: 'Avatar',
            overview: 'A marine on Pandora.',
            poster_path: 'https://img.example/avatar.jpg',
            link: 'https://example.com/avatar',
        }], ctx());
        const item = out[0]!;
        expect(get(item, 'description')).toBe('A marine on Pandora.');
        expect(get(item, 'imageUrl')).toBe('https://img.example/avatar.jpg');
        expect(get(item, 'url')).toBe('https://example.com/avatar');
    });

    it('canonicalises a noisy title without AI', async () => {
        const pipeline = buildDefaultPipeline();
        const out = await pipeline.run([{ title: 'Avatar (2009) - IMDb' }], ctx());
        const item = out[0]!;
        expect(get(item, 'canonicalName')).toBe('Avatar (2009)');
        // The raw name is never lost, only deprioritised.
        expect(get(item, 'aliases')).toEqual(['Avatar (2009) - IMDb']);
        // Still a deterministic source: no fabricated classification confidence.
        expect(get(item, 'confidence')).toBeUndefined();
    });

    it('returns an empty batch unchanged', async () => {
        const pipeline = buildDefaultPipeline();
        const out = await pipeline.run([], ctx());
        expect(out).toEqual([]);
    });
});
