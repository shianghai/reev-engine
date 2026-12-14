import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { validateManifest } from '../manifest_validator.js';

/**
 * The core-entity-field rules from the plan's §3.4 severity matrix.
 *
 * The load-bearing constraint: a validator that rejects the plugin set already
 * shipping is a validator people disable. So only `name` is an error, and only
 * for standard sources — every shipped manifest must keep validating.
 */

function manifest(name: string): Record<string, unknown> {
    return parseYaml(readFileSync(`plugins/${name}/plugin.yaml`, 'utf8')) as Record<string, unknown>;
}

/** The loader normalises a missing auth block before validating; mirror that. */
function normalised(name: string): Record<string, unknown> {
    const m = manifest(name);
    if (!m['auth']) m['auth'] = { type: 'none' };
    return m;
}

describe('shipped manifests', () => {
    it.each(['google', 'tmdb', 'golly'])('%s validates with zero errors', (name) => {
        const res = validateManifest(normalised(name));
        expect(res.errors).toEqual([]);
        expect(res.valid).toBe(true);
    });
});

describe('core entity field rules', () => {
    const base = {
        name: 'demo', displayName: 'Demo', version: '1.0.0',
        baseUrl: 'https://example.com', auth: { type: 'none' },
        idProps: ['title'],
        trustScore: { source: 5, tier: 'free_structured' },
        persist: false,
    };

    const endpoint = (schemaMapper: Record<string, string>[]) => ({
        name: 'search', path: '/s', searchParam: 'q', category: 'movie',
        pagination: { type: 'page', param: 'page', responsePaths: { results: 'items' } },
        schemaMapper,
    });

    function check(schemaMapper: Record<string, string>[], behavior?: { type: string }) {
        return validateManifest({
            ...base,
            ...(behavior ? { behavior } : {}),
            endpoints: [endpoint(schemaMapper)],
        });
    }

    it('errors when a standard source cannot resolve name', () => {
        const res = check([{ description: 'overview' }]);
        expect(res.valid).toBe(false);
        expect(res.errors.some((e) => e.includes('"name"'))).toBe(true);
    });

    it('accepts any conventional alias for name', () => {
        for (const alias of ['name', 'title', 'full_name']) {
            expect(check([{ [alias]: 'x' }]).errors).toEqual([]);
        }
    });

    it('only WARNS about a missing name on an ai_enriched source', () => {
        // AI extraction supplies it at runtime, so erroring would be wrong.
        const res = check([{ description: 'snippet' }], { type: 'ai_enriched' });
        expect(res.errors).toEqual([]);
        expect(res.warnings.some((w) => w.includes('"name"'))).toBe(true);
    });

    it.each(['description', 'image_url', 'url'])(
        'only warns about a missing %s, never errors',
        (field) => {
            const res = check([{ name: 'title' }]);
            expect(res.errors).toEqual([]);
            expect(res.warnings.some((w) => w.includes(`"${field}"`))).toBe(true);
        },
    );

    it('accepts conventional aliases for the other three fields', () => {
        const res = check([
            { name: 'title' }, { overview: 'o' }, { poster_path: 'p' }, { link: 'l' },
        ]);
        expect(res.warnings.filter((w) => w.includes('core entity field'))).toEqual([]);
    });

    it('does not warn that a core field is absent from the category schema', () => {
        // MovieSchema declares no `url`, but a movie still has one — the entity
        // model asks for it, so mapping it must not read as a mistake.
        const res = check([{ name: 'title' }, { url: 'link' }]);
        expect(res.warnings.some((w) => w.includes('not defined in the "movie" schema'))).toBe(false);
    });
});

describe('the gaps the plan flagged, now closed', () => {
    it.each(['google', 'tmdb', 'golly'])(
        '%s resolves every core entity field on every endpoint',
        (name) => {
            const res = validateManifest(normalised(name));
            const coreWarnings = res.warnings.filter((w) => w.includes('core entity field'));
            expect(coreWarnings).toEqual([]);
        },
    );

    it('builds a tmdb url from the numeric record id', () => {
        // The API returns no canonical page URL, so the `prefix` transform
        // constructs one — which required prefix to accept numbers.
        const m = manifest('tmdb') as { endpoints: Array<Record<string, unknown>> };
        const movie = m.endpoints.find((e) => e['name'] === 'searchMovie')!;
        const transforms = movie['fieldTransforms'] as Record<string, { value?: string }>;
        expect(transforms['id']?.value).toContain('themoviedb.org/movie/');
        expect(movie['schemaMapper']).toContainEqual({ url: 'id' });
    });
});
