import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { validateManifest, validateDetailBlock } from '../manifest_validator.js';
import { resolveDetailId } from '../generic_wrapper.js';

function tmdbWith(detail: unknown): Record<string, unknown> {
    const m = parseYaml(readFileSync('plugins/tmdb/plugin.yaml', 'utf8')) as {
        endpoints: Array<Record<string, unknown>>;
    };
    m.endpoints[0]!['detail'] = detail;
    return m as unknown as Record<string, unknown>;
}

const errorsOf = (detail: unknown): string[] => {
    const errors: string[] = [];
    validateDetailBlock('searchMovie', detail, errors);
    return errors;
};

describe('endpoint detail block', () => {
    it('accepts the shipped TMDB detail config', () => {
        expect(errorsOf({
            path: '/movie/{id}', idFrom: 'url', idPattern: '(\\d+)$', params: { language: 'en-US' },
        })).toEqual([]);
        expect(validateManifest(tmdbWith({ path: '/movie/{id}', idFrom: 'itemInfo.id' })).errors).toEqual([]);
    });

    it('is optional', () => {
        const m = tmdbWith(undefined);
        delete (m['endpoints'] as Array<Record<string, unknown>>)[0]!['detail'];
        expect(validateManifest(m).valid).toBe(true);
    });

    it('requires an {id} placeholder in the path', () => {
        expect(errorsOf({ path: '/movie', idFrom: 'url' }).join()).toMatch(/\{id\}/);
    });

    it('requires path and idFrom', () => {
        const errors = errorsOf({}).join('\n');
        expect(errors).toMatch(/detail\.path is required/);
        expect(errors).toMatch(/detail\.idFrom is required/);
    });

    it('rejects a bad or group-less idPattern', () => {
        expect(errorsOf({ path: '/m/{id}', idFrom: 'url', idPattern: '(' }).join()).toMatch(/valid regular expression/);
        expect(errorsOf({ path: '/m/{id}', idFrom: 'url', idPattern: '\\d+' }).join()).toMatch(/capture group/);
    });

    it('rejects a non-GET method, non-object detail and bad responsePath', () => {
        expect(errorsOf({ path: '/m/{id}', idFrom: 'url', method: 'POST' }).join()).toMatch(/GET/);
        expect(errorsOf('nope').join()).toMatch(/must be an object/);
        expect(errorsOf({ path: '/m/{id}', idFrom: 'url', responsePath: 5 }).join()).toMatch(/responsePath/);
    });

    it('surfaces detail errors through validateManifest', () => {
        const res = validateManifest(tmdbWith({ path: '/movie', idFrom: 'url' }));
        expect(res.valid).toBe(false);
        expect(res.errors.join()).toMatch(/detail\.path/);
    });
});

describe('resolveDetailId', () => {
    it('reads a dot path', () => {
        expect(resolveDetailId({ itemInfo: { id: 603 } }, 'itemInfo.id')).toBe('603');
    });

    it('extracts capture group 1 with idPattern', () => {
        expect(resolveDetailId({ url: 'https://www.themoviedb.org/movie/603' }, 'url', '(\\d+)$')).toBe('603');
    });

    it('returns null when the path or pattern does not resolve', () => {
        expect(resolveDetailId({}, 'itemInfo.id')).toBeNull();
        expect(resolveDetailId({ url: 'https://x/none' }, 'url', '(\\d+)$')).toBeNull();
    });
});
