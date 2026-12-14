import { describe, it, expect } from 'vitest';
import { normalizeName } from '../normalize_name.js';

/** Convenience: just the cleaned string. */
function n(raw: string, host?: string): string | undefined {
    return normalizeName(raw, host !== undefined ? { host } : {})?.canonicalName;
}

describe('normalizeName', () => {
    describe('site-suffix segments', () => {
        it.each([
            ['The Matrix (film) - Wikipedia', 'The Matrix (film)'],
            ['Inception (2010) - IMDb', 'Inception (2010)'],
            ['Interstellar | Rotten Tomatoes', 'Interstellar'],
            ['Dune: Part Two — Metacritic', 'Dune: Part Two'],
            ['Apple iPhone 17 Pro | Amazon.com', 'Apple iPhone 17 Pro'],
            ['The Matrix - Wikipedia, the free encyclopedia', 'The Matrix'],
        ])('strips %j', (input, expected) => {
            expect(n(input)).toBe(expected);
        });

        it('strips several trailing publisher segments at once', () => {
            expect(n('iPhone 17 Pro | Free Delivery | Buy Online')).toBe('iPhone 17 Pro');
        });

        it('refuses to reduce an all-publisher title to a bare site name', () => {
            // Every segment is on the stop-list. Returning "Wikipedia" as the
            // entity would be confidently wrong, so the raw string is kept and
            // the item is handed to the AI fallback instead.
            const res = normalizeName('Wikipedia | YouTube | IMDb');
            expect(res?.canonicalName).toBe('Wikipedia | YouTube | IMDb');
            expect(res?.needsAi).toBe(true);
        });

        it('uses the item host to recognise the site name', () => {
            expect(n('Sony WH-1000XM5 Headphones - ShopName', 'www.shopname.com'))
                .toBe('Sony WH-1000XM5 Headphones');
        });

        it('keeps a trailing segment that is not the publisher', () => {
            expect(n('Dune - Part Two')).toBe('Dune - Part Two');
        });
    });

    describe('marketing prefixes', () => {
        it.each([
            ['Buy iPhone 17 Pro Max', 'iPhone 17 Pro Max'],
            ['Shop Nike Air Max 90', 'Nike Air Max 90'],
            ['Cheap Flights to Tokyo', 'Flights to Tokyo'],
            ['Top 10 Espresso Machines', 'Espresso Machines'],
        ])('strips %j', (input, expected) => {
            expect(n(input)).toBe(expected);
        });

        it('strips stacked prefixes', () => {
            expect(n('Buy Cheap Sony Headphones')).toBe('Sony Headphones');
        });
    });

    describe('bracketed noise', () => {
        it.each([
            ['Bohemian Rhapsody (Official Video)', 'Bohemian Rhapsody'],
            ['Blinding Lights (Official Music Video)', 'Blinding Lights'],
            ['Planet Earth II [HD]', 'Planet Earth II'],
            ['Cosmos (4K)', 'Cosmos'],
        ])('strips %j', (input, expected) => {
            expect(n(input)).toBe(expected);
        });

        it('KEEPS a year parenthetical — it disambiguates films', () => {
            expect(n('Dune (2021)')).toBe('Dune (2021)');
            expect(n('Dune (1984)')).toBe('Dune (1984)');
        });
    });

    describe('casing and whitespace', () => {
        it('title-cases a shouted name but leaves model numbers alone', () => {
            expect(n('SONY WH-1000XM5 HEADPHONES')).toBe('Sony WH-1000XM5 Headphones');
        });

        it('leaves a single all-caps token alone', () => {
            expect(n('NASA')).toBe('NASA');
        });

        it('collapses whitespace and strips zero-width characters', () => {
            expect(n('  The​   Matrix  ')).toBe('The Matrix');
        });
    });

    describe('the overreach guard', () => {
        it('falls back when the prefix/bracket rules would strip more than 70%', () => {
            // "Official" is a strippable prefix, but removing it leaves too
            // little of the segment to trust.
            const res = normalizeName('Official (HD)');
            expect(res?.canonicalName).toBe('Official (HD)');
        });

        it('does not hand back a bare marketing word as the entity', () => {
            // Segment-stripping reduces this to "Buy", which names nothing.
            const input = 'Buy | Wikipedia, the free encyclopedia and more reviews here';
            const res = normalizeName(input);
            expect(res?.canonicalName).toBe(input);
            expect(res?.needsAi).toBe(true);
        });

        it('does not split a hyphenated word', () => {
            expect(n('Spider-Man')).toBe('Spider-Man');
            expect(n('Wal-Mart Stores')).toBe('Wal-Mart Stores');
        });

        it('returns null for unusable input', () => {
            expect(normalizeName('')).toBeNull();
            expect(normalizeName('   ')).toBeNull();
            expect(normalizeName(null)).toBeNull();
            expect(normalizeName(42)).toBeNull();
        });
    });

    describe('confidence and needsAi', () => {
        it('scores an already-clean name 1.0 and does not ask for AI', () => {
            const res = normalizeName('The Matrix');
            expect(res).toMatchObject({ confidence: 1, needsAi: false, ruleFired: false });
        });

        it('scores a successfully cleaned name 0.9 and does not ask for AI', () => {
            const res = normalizeName('Inception (2010) - IMDb');
            expect(res).toMatchObject({ confidence: 0.9, needsAi: false, ruleFired: true });
        });

        it('asks for AI when the result is still headline-shaped', () => {
            const res = normalizeName(
                'the best deals on every single one of these amazing new phones today',
            );
            expect(res?.needsAi).toBe(true);
            expect(res?.confidence).toBe(0.5);
        });

        it('asks for AI when a separator survives', () => {
            const res = normalizeName('Dune - Part Two');
            expect(res?.needsAi).toBe(true);
        });
    });
});
