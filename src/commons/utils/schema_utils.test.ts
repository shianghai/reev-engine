import { describe, it, expect } from 'vitest';
import { getSchemaData } from './schema_utils.js';
import type { SchemaMapperEntry } from '../types/config.js';

describe('getSchemaData', () => {
    it('maps flat fields from data to schema keys', () => {
        const data = { title: 'Inception', year: 2010 };
        const mapper: SchemaMapperEntry[] = [
            { movieTitle: 'title' },
            { releaseYear: 'year' },
        ];

        const result = getSchemaData(data, mapper);
        expect(result).toEqual({ movieTitle: 'Inception', releaseYear: 2010 });
    });

    it('returns null for missing keys (not undefined)', () => {
        const data = { title: 'Inception' };
        const mapper: SchemaMapperEntry[] = [
            { movieTitle: 'title' },
            { director: 'director_name' },
        ];

        const result = getSchemaData(data, mapper);
        expect(result.movieTitle).toBe('Inception');
        expect(result.director).toBeNull();
    });

    it('preserves falsy values (0, false, empty string)', () => {
        const data = { score: 0, active: false, note: '' };
        const mapper: SchemaMapperEntry[] = [
            { score: 'score' },
            { active: 'active' },
            { note: 'note' },
        ];

        const result = getSchemaData(data, mapper);
        expect(result.score).toBe(0);
        expect(result.active).toBe(false);
        expect(result.note).toBe('');
    });

    it('traverses nested array paths', () => {
        const data = {
            pagemap: {
                cse_image: [{ src: 'https://img.example.com/photo.jpg' }],
            },
        };
        const mapper: SchemaMapperEntry[] = [
            { thumbnail: ['pagemap', 'cse_image', 'src'] },
        ];

        const result = getSchemaData(data, mapper);
        expect(result.thumbnail).toBe('https://img.example.com/photo.jpg');
    });

    it('returns null for non-traversable nested paths', () => {
        const data = { pagemap: null };
        const mapper: SchemaMapperEntry[] = [
            { thumbnail: ['pagemap', 'cse_image', 'src'] },
        ];

        const result = getSchemaData(data, mapper);
        expect(result.thumbnail).toBeNull();
    });

    it('handles empty schemaMapper', () => {
        const data = { title: 'Inception' };
        const result = getSchemaData(data, []);
        expect(result).toEqual({});
    });
});
