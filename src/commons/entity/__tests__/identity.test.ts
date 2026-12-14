import { describe, it, expect } from 'vitest';
import {
    canonicalizeUrl,
    resolveIdentityKeys,
    identityMatches,
    strongKeys,
    isWeakKey,
} from '../identity.js';

describe('canonicalizeUrl', () => {
    it('lowercases the host, drops the scheme, www. and the trailing slash', () => {
        expect(canonicalizeUrl('HTTPS://WWW.Example.com/Path/')).toBe('example.com/Path');
    });

    it('strips tracking parameters but keeps meaningful ones', () => {
        expect(canonicalizeUrl('https://shop.com/p?id=42&utm_source=x&gclid=y&fbclid=z&ref=nav'))
            .toBe('shop.com/p?id=42');
    });

    it('sorts surviving parameters so their order stops mattering', () => {
        expect(canonicalizeUrl('https://a.com/x?b=2&a=1'))
            .toBe(canonicalizeUrl('https://a.com/x?a=1&b=2'));
    });

    it('drops the fragment', () => {
        expect(canonicalizeUrl('https://a.com/x#section')).toBe('a.com/x');
    });

    it('accepts a scheme-less URL', () => {
        expect(canonicalizeUrl('example.com/thing')).toBe('example.com/thing');
    });

    it('rejects anything that is not an http(s) URL', () => {
        expect(canonicalizeUrl('javascript:alert(1)')).toBeUndefined();
        expect(canonicalizeUrl('mailto:a@b.com')).toBeUndefined();
        expect(canonicalizeUrl('')).toBeUndefined();
        expect(canonicalizeUrl(null)).toBeUndefined();
        expect(canonicalizeUrl(42)).toBeUndefined();
    });
});

describe('resolveIdentityKeys', () => {
    it('prefers the promoted url column over itemInfo', () => {
        const keys = resolveIdentityKeys({
            url: 'https://www.a.com/real',
            itemInfo: { url: 'https://www.a.com/other' },
        });
        expect(keys).toContain('url:a.com/real');
        expect(keys).not.toContain('url:a.com/other');
    });

    it('falls back through itemInfo url fields', () => {
        expect(resolveIdentityKeys({ itemInfo: { link: 'https://a.com/x' } }))
            .toContain('url:a.com/x');
        expect(resolveIdentityKeys({ itemInfo: { product_url: 'https://a.com/y' } }))
            .toContain('url:a.com/y');
    });

    it('namespaces a source external id by source', () => {
        const keys = resolveIdentityKeys({
            sourceName: 'tmdb',
            itemInfo: { id: 27205 },
        });
        expect(keys).toContain('ext:tmdb:27205');
    });

    it('prefers external_id over a generic id', () => {
        const keys = resolveIdentityKeys({
            sourceName: 'golly',
            itemInfo: { external_id: 'B0ABC', id: 'ignored' },
        });
        expect(keys).toContain('ext:golly:b0abc');
        expect(keys).not.toContain('ext:golly:ignored');
    });

    it('emits published global identifiers with their own namespace', () => {
        const keys = resolveIdentityKeys({
            itemInfo: { isbn: '978-0-13-235088-4', imdb_id: 'tt1375666' },
        });
        expect(keys).toContain('isbn:9780132350884');
        expect(keys).toContain('imdb:tt1375666');
    });

    it('emits the weak key scoped to the category', () => {
        const keys = resolveIdentityKeys({ canonicalKey: 'Mercury', category: 'place' });
        expect(keys).toContain('canon:place:mercury');
    });

    it('omits the weak key when the category is missing', () => {
        expect(resolveIdentityKeys({ canonicalKey: 'Mercury' })).toEqual([]);
    });

    it.each(['unknown', 'inferenced'])(
        'omits the weak key for the non-discriminating category %j',
        (category) => {
            // Matching on `canon:unknown:x` is name-only matching wearing a
            // disguise: it merged an Apple store page into a Wikipedia article
            // because both were titled "iPhone 16".
            const keys = resolveIdentityKeys({ canonicalKey: 'iPhone 16', category });
            expect(keys.filter((k) => k.startsWith('canon:'))).toEqual([]);
        },
    );

    it('still emits strong keys for an unclassified item', () => {
        const keys = resolveIdentityKeys({
            url: 'https://apple.com/iphone-16', canonicalKey: 'iPhone 16', category: 'unknown',
        });
        expect(keys).toEqual(['url:apple.com/iphone-16']);
    });

    it('deduplicates', () => {
        const keys = resolveIdentityKeys({
            url: 'https://a.com/x',
            itemInfo: { url: 'https://a.com/x', link: 'https://a.com/x' },
        });
        expect(keys.filter((k) => k.startsWith('url:'))).toHaveLength(1);
    });

    it('returns an empty set rather than a fabricated key', () => {
        expect(resolveIdentityKeys({ itemInfo: {} })).toEqual([]);
    });
});

describe('identityMatches', () => {
    it('matches on a shared strong key', () => {
        expect(identityMatches(['url:a.com/x', 'canon:movie:dune'], ['url:a.com/x'])).toBe(true);
    });

    it('matches on a shared weak key within the same category', () => {
        // The category is baked into the weak key, so equality IS the rule.
        expect(identityMatches(['canon:movie:dune'], ['canon:movie:dune'])).toBe(true);
    });

    it('does NOT match the same name across different categories', () => {
        // "Mercury" the planet must not collapse into "Mercury" the element.
        expect(identityMatches(['canon:place:mercury'], ['canon:chemical_element:mercury']))
            .toBe(false);
    });

    it('does not match empty sets', () => {
        expect(identityMatches([], ['url:a.com/x'])).toBe(false);
        expect(identityMatches(['url:a.com/x'], [])).toBe(false);
    });

    it('recognises the re-titled Google page the plan describes', () => {
        // Same page, different <title> — constructId would produce two ids.
        const first = resolveIdentityKeys({
            url: 'https://shop.com/p/iphone-17?utm_source=google',
            canonicalKey: 'iPhone 17 Pro', category: 'product',
        });
        const second = resolveIdentityKeys({
            url: 'https://www.shop.com/p/iphone-17/?gclid=abc',
            canonicalKey: 'Buy iPhone 17 Pro Max Cheap', category: 'product',
        });
        expect(identityMatches(first, second)).toBe(true);
    });
});

describe('key grading', () => {
    it('classifies the canon: prefix as weak and everything else as strong', () => {
        expect(isWeakKey('canon:movie:dune')).toBe(true);
        expect(isWeakKey('url:a.com/x')).toBe(false);
        expect(strongKeys(['url:a.com/x', 'canon:movie:dune', 'ext:tmdb:1']))
            .toEqual(['url:a.com/x', 'ext:tmdb:1']);
    });
});
