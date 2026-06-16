import { describe, it, expect } from 'vitest';
import { sanitizeSearchQuery } from './sanitize.js';

describe('sanitizeSearchQuery', () => {
    it('returns null for empty / undefined / null input', () => {
        expect(sanitizeSearchQuery(undefined)).toBeNull();
        expect(sanitizeSearchQuery(null)).toBeNull();
        expect(sanitizeSearchQuery('')).toBeNull();
        expect(sanitizeSearchQuery('   ')).toBeNull();
    });

    it('trims leading and trailing whitespace', () => {
        expect(sanitizeSearchQuery('  hello  ')).toBe('hello');
    });

    it('collapses consecutive whitespace to a single space', () => {
        expect(sanitizeSearchQuery('the   matrix   reloaded')).toBe('the matrix reloaded');
    });

    it('strips ASCII control characters', () => {
        expect(sanitizeSearchQuery('hello\x00world\x1Ftest')).toBe('hello world test');
    });

    it('truncates to 500 characters', () => {
        const long = 'a'.repeat(600);
        const result = sanitizeSearchQuery(long)!;
        expect(result.length).toBe(500);
    });

    it('preserves valid unicode characters', () => {
        expect(sanitizeSearchQuery('日本語テスト')).toBe('日本語テスト');
        expect(sanitizeSearchQuery('café résumé')).toBe('café résumé');
    });

    it('handles mixed control chars and whitespace', () => {
        expect(sanitizeSearchQuery('\t\nhello\r\n  world\t')).toBe('hello world');
    });
});
