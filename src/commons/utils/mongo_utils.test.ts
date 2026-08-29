import { describe, it, expect, vi } from 'vitest';
import { buildReevItem, buildReevDocuments, constructId, destructId } from './mongo_utils.js';
import { toLegacyTrustScore } from '../quality/compute_quality.js';
import { PIPELINE_FIELDS } from '../pipeline/types.js';
import type { DbItemProps } from '../types/engine.js';

// Suppress logger output
vi.mock('./logger.js', () => ({
    default: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    },
}));

describe('constructId', () => {
    it('builds a JSON string from specified props', () => {
        const data = { title: 'Inception', year: 2010, director: 'Nolan' };
        const result = constructId(data, ['title', 'year']);
        expect(result).toBe(JSON.stringify({ title: 'Inception', year: 2010 }));
    });

    it('includes undefined for missing props', () => {
        const data = { title: 'Inception' };
        const result = constructId(data, ['title', 'missing']);
        const parsed = JSON.parse(result) as Record<string, unknown>;
        expect(parsed['title']).toBe('Inception');
        expect(parsed['missing']).toBeUndefined();
    });

    it('returns "{}" for empty _idProps', () => {
        expect(constructId({ a: 1 }, [])).toBe('{}');
    });
});

describe('destructId', () => {
    it('parses a JSON id string back to an object', () => {
        const id = JSON.stringify({ title: 'Inception', year: 2010 });
        expect(destructId(id)).toEqual({ title: 'Inception', year: 2010 });
    });
});

describe('buildReevItem', () => {
    const baseDbProps: DbItemProps = {
        searchPhrase: 'test query',
        sourceEndpoint: 'searchGoogle',
        sourceUrl: 'https://www.googleapis.com/customsearch/v1',
        sourceName: 'google',
        category: 'google',
        trustScore: { source: 5, aiEnriched: 8, tier: 'free_structured' },
    };

    it('uses extracted data when present', () => {
        const item = {
            _extractedData: { title: 'Inception', year: 2010 },
            _classifiedCategory: 'movie',
            _aiContext: { ai_relevance_score: 0.9, ai_content_quality: 'high' as const },
        };

        const result = buildReevItem(item, baseDbProps, ['title'], []);
        expect(result.category).toBe('movie');
        expect(result.schemaData['title']).toBe('Inception');
        expect(result.schemaData['_aiContext']).toBeDefined();
    });

    it('falls back to schema mapper when no extracted data', () => {
        const item = { name: 'Some result', link: 'https://example.com' };
        const mapper = [{ resultName: 'name' }, { resultLink: 'link' }];

        const result = buildReevItem(item, baseDbProps, ['name'], mapper);
        expect(result.category).toBe('google');
        expect(result.schemaData['resultName']).toBe('Some result');
        expect(result.schemaData['resultLink']).toBe('https://example.com');
    });

    // ── endpoints with a custom transformer ──

    describe('preserveItemShape', () => {
        it('keeps the transformer output verbatim instead of re-mapping it', () => {
            const transformed = {
                title: 'iPhone 15 Pro Max 256GB',
                variants: { 'Black - Amazon': { price: 999, currency: 'USD' } },
            };
            const mapper = [{ title: 'title' }, { price: 'price' }];

            const result = buildReevItem(transformed, baseDbProps, ['title'], mapper, {
                preserveItemShape: true,
            });

            // The mapper names no `variants`, so re-mapping would drop it and
            // add a null `price` the transformer deliberately nested away.
            expect(result.schemaData['variants']).toEqual(transformed.variants);
            expect(result.schemaData['title']).toBe('iPhone 15 Pro Max 256GB');
            expect(result.schemaData).not.toHaveProperty('price');
        });

        it('strips the pipeline transport fields from the preserved item', () => {
            const transformed = {
                title: 'iPhone 15 Pro Max 256GB',
                [PIPELINE_FIELDS.name]: 'iPhone 15 Pro Max 256GB',
                [PIPELINE_FIELDS.subcategory]: 'Product',
            };

            const result = buildReevItem(transformed, baseDbProps, ['title'], [], {
                preserveItemShape: true,
            });

            expect(result.schemaData).not.toHaveProperty(PIPELINE_FIELDS.name);
            expect(result.schemaData).not.toHaveProperty(PIPELINE_FIELDS.subcategory);
            // …but they still land on the top-level entity columns.
            expect(result.name).toBe('iPhone 15 Pro Max 256GB');
            expect(result.subcategory).toBe('Product');
        });

        it('leaves AI-extracted items on the extraction path', () => {
            const item = {
                _extractedData: { title: 'Inception' },
                _classifiedCategory: 'movie',
            };

            const result = buildReevItem(item, baseDbProps, ['title'], [], {
                preserveItemShape: true,
            });

            expect(result.schemaData).toEqual({ title: 'Inception' });
            expect(result.schemaData).not.toHaveProperty('_extractedData');
        });
    });

    // ── `inferenced` endpoints (ai_enriched sources like Google) ──

    describe('when an inferenced endpoint fails to classify', () => {
        // What the worker hands over when the crawl or the AI provider fails:
        // the raw search result, with the AI transport fields explicitly null.
        const inferencedProps: DbItemProps = { ...baseDbProps, category: 'inferenced' };
        const googleMapper = [
            { title: 'title' },
            { description: 'snippet' },
            { url: 'link' },
            { display_url: 'displayLink' },
        ];
        const unclassified = {
            title: 'The Matrix (1999) - IMDb',
            snippet: 'A computer hacker learns...',
            link: 'https://www.imdb.com/title/tt0133093/',
            displayLink: 'www.imdb.com',
            _classifiedCategory: null,
            _extractedData: null,
            _aiContext: null,
        };

        it('never persists the "inferenced" sentinel as a category', () => {
            const result = buildReevItem(unclassified, inferencedProps, ['title'], googleMapper);
            expect(result.category).not.toBe('inferenced');
            expect(result.category).toBe('google');
        });

        it('still populates itemInfo from the schema mapper', () => {
            const result = buildReevItem(unclassified, inferencedProps, ['title'], googleMapper);
            expect(result.schemaData['title']).toBe('The Matrix (1999) - IMDb');
            expect(result.schemaData['url']).toBe('https://www.imdb.com/title/tt0133093/');
            expect(result.schemaData['description']).toBe('A computer hacker learns...');
        });

        it('validates the mapped fields against the fallback schema', () => {
            // `bogus_field` is in no registry schema; an unclassified record is
            // held to the same shape a classified one is.
            const result = buildReevItem(
                { ...unclassified, extra: 'nope' },
                inferencedProps,
                ['title'],
                [...googleMapper, { bogus_field: 'extra' }],
            );
            expect(result.schemaData).not.toHaveProperty('bogus_field');
            expect(result.schemaData['title']).toBe('The Matrix (1999) - IMDb');
        });

        it('is not marked enriched — the AI produced no fields', () => {
            const result = buildReevItem(unclassified, inferencedProps, ['title'], googleMapper);
            expect(result.enriched).toBe(false);
        });

        it('still honours a successful classification', () => {
            const result = buildReevItem(
                { ...unclassified, _classifiedCategory: 'movie', _extractedData: { title: 'The Matrix' } },
                inferencedProps,
                ['title'],
                googleMapper,
            );
            expect(result.category).toBe('movie');
            expect(result.schemaData['title']).toBe('The Matrix');
        });

        it('falls back when extraction succeeded but classification did not', () => {
            const result = buildReevItem(
                { ...unclassified, _extractedData: { title: 'The Matrix', description: 'A hacker...' } },
                inferencedProps,
                ['title'],
                googleMapper,
            );
            expect(result.category).toBe('google');
            expect(result.schemaData['title']).toBe('The Matrix');
        });

        it('leaves a deterministic source\'s mapper output untouched', () => {
            // Only the inferenced fallback validates mapper output. Stripping
            // fields for a plugin that declared its own category would be
            // silent data loss.
            const result = buildReevItem(
                { name: 'Some result', link: 'https://example.com' },
                baseDbProps,
                ['name'],
                [{ resultName: 'name' }, { resultLink: 'link' }],
            );
            expect(result.schemaData['resultName']).toBe('Some result');
            expect(result.schemaData['resultLink']).toBe('https://example.com');
        });
    });

    it('strips trustScore from cleanDbProps', () => {
        const item = { title: 'Test' };
        const result = buildReevItem(item, baseDbProps, ['title'], []);
        expect(result.cleanDbProps).not.toHaveProperty('trustScore');
        expect(result.cleanDbProps.searchPhrase).toBe('test query');
    });

    // ── Quality model ──

    it('scores every source, not just AI-enriched ones', () => {
        // The old blend only fired when `_aiContext` was present, so a standard
        // source's score was its manifest constant forever.
        const result = buildReevItem({ title: 'Test' }, baseDbProps, ['title'], []);

        expect(result.quality).toBeDefined();
        expect(result.quality.overall).toBeGreaterThan(0);
        expect(result.quality.completeness).toBeGreaterThanOrEqual(0);
        expect(result.quality.validity).toBeGreaterThanOrEqual(0);
    });

    it('derives the legacy trustScore from quality.overall', () => {
        const result = buildReevItem({ title: 'Test' }, baseDbProps, ['title'], []);
        expect(result.trustScore).toBe(toLegacyTrustScore(result.quality.overall));
        expect(result.trustScore).toBeLessThanOrEqual(10);
    });

    it('PRESERVES the provenance tier through AI enrichment', () => {
        // The old code overwrote trustTier with 'ai_enriched', destroying
        // whether the source was paid/official/scraped.
        const item = {
            _extractedData: { title: 'Inception' },
            _classifiedCategory: 'movie',
            _aiContext: { ai_relevance_score: 0.9, ai_content_quality: 'high' as const },
        };
        const result = buildReevItem(item, baseDbProps, ['title'], []);

        expect(result.trustTier).toBe('free_structured');
        expect(result.enriched).toBe(true);
    });

    it('marks non-enriched records as such', () => {
        const result = buildReevItem({ title: 'Test' }, baseDbProps, ['title'], []);
        expect(result.enriched).toBe(false);
    });

    it('leaves consensus unresolved — a worker sees only one source', () => {
        const result = buildReevItem({ title: 'Test' }, baseDbProps, ['title'], []);
        expect(result.quality.factors['consensus']).toBeNull();
        expect(result.quality.factors['sourceCount']).toBe(1);
    });

    it('defaults to unreviewed and honours a supplied review', () => {
        const auto = buildReevItem({ title: 'Test' }, baseDbProps, ['title'], []);
        expect(auto.review.state).toBe('unreviewed');

        const reviewed = buildReevItem({ title: 'Test' }, baseDbProps, ['title'], [], {
            review: { state: 'approved', reviewerRole: 'senior' },
        });
        expect(reviewed.review.state).toBe('approved');
        expect(reviewed.quality.accuracy).toBeGreaterThan(auto.quality.accuracy);
    });

    it('carries the AI classification confidence into the score', () => {
        const confident = buildReevItem(
            { title: 'Test', [PIPELINE_FIELDS.confidence]: 0.95 }, baseDbProps, ['title'], [],
        );
        const unsure = buildReevItem(
            { title: 'Test', [PIPELINE_FIELDS.confidence]: 0.3 }, baseDbProps, ['title'], [],
        );

        expect(confident.confidence).toBe(0.95);
        expect(confident.quality.accuracy).toBeGreaterThan(unsure.quality.accuracy);
    });

    it('leaves confidence unset for deterministic sources', () => {
        // Previously defaulted to a perfect 1, which let a made-up factor
        // dominate the accuracy blend for every non-AI record.
        const result = buildReevItem({ title: 'Test' }, baseDbProps, ['title'], []);
        expect(result.confidence).toBeUndefined();
        expect(result.quality.factors['extractionConfidence']).toBeNull();
    });

    it('falls back to a safe profile when the manifest declares no trustScore', () => {
        const noTrust = { ...baseDbProps, trustScore: undefined } as unknown as DbItemProps;
        const result = buildReevItem({ title: 'Test' }, noTrust, ['title'], []);
        expect(result.quality.overall).toBeGreaterThan(0);
        expect(result.trustTier).toBe('unknown');
    });
});

describe('buildReevDocuments', () => {
    const dbProps: DbItemProps = {
        searchPhrase: 'widget',
        sourceEndpoint: 'searchGolly',
        sourceUrl: 'https://golly.live',
        sourceName: 'golly',
        category: 'product',
        trustScore: { source: 8, tier: 'paid_structured', authority: 85, independent: true },
    };

    it('produces persisted-shape documents carrying the quality breakdown', () => {
        const { docs } = buildReevDocuments(
            [{ [PIPELINE_FIELDS.name]: 'Widget Pro', title: 'Widget Pro' }],
            dbProps, ['title'], [{ title: 'title' }],
        );

        expect(docs).toHaveLength(1);
        expect(docs[0]!.id).toBeDefined();
        expect(docs[0]!.quality.overall).toBeGreaterThan(0);
        expect(docs[0]!['trustTier']).toBe('paid_structured');
        expect(docs[0]!['review']).toEqual({ state: 'unreviewed' });
        expect(docs[0]!['fetchedAt']).toBeInstanceOf(Date);
    });

    it('emits consensus fingerprints carrying the source authority', () => {
        const { consensusEntries } = buildReevDocuments(
            [{ [PIPELINE_FIELDS.name]: 'Widget Pro', title: 'Widget Pro' }],
            dbProps, ['title'], [{ title: 'title' }],
        );

        expect(consensusEntries).toHaveLength(1);
        expect(consensusEntries[0]!.sourceName).toBe('golly');
        expect(consensusEntries[0]!.authority).toBe(85);
        expect(consensusEntries[0]!.independent).toBe(true);
        expect(consensusEntries[0]!.fields['title']).toBe('widget pro');
    });

    it('skips fingerprints for records with no usable name — nothing to group on', () => {
        const { docs, consensusEntries } = buildReevDocuments(
            [{ sku: 'A1' }], dbProps, ['sku'], [{ sku: 'sku' }],
        );

        expect(docs).toHaveLength(1);
        expect(consensusEntries).toHaveLength(0);
    });
});
