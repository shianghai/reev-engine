import { describe, it, expect } from 'vitest';
import {
    ConsensusCollector,
    resolveConsensus,
    normaliseKey,
    comparableFields,
    type ConsensusEntry,
} from '../consensus.js';
import { NEUTRAL_SCORE } from '../weights.js';

function entry(overrides: Partial<ConsensusEntry> & Pick<ConsensusEntry, 'itemId' | 'sourceName'>): ConsensusEntry {
    return {
        name: 'Widget Pro',
        authority: 60,
        independent: true,
        fields: {},
        ...overrides,
    };
}

describe('normaliseKey', () => {
    it('collapses case, punctuation and whitespace', () => {
        expect(normaliseKey('  The Widget-Pro (2026)!  ')).toBe('the widget pro 2026');
    });

    it('groups the same entity written differently by two sources', () => {
        expect(normaliseKey('iPhone 17 Pro Max')).toBe(normaliseKey('iphone 17  pro max'));
    });

    it('does NOT fuzzily merge genuinely different entities', () => {
        expect(normaliseKey('Widget Pro')).not.toBe(normaliseKey('Widget Pro 2'));
    });
});

describe('comparableFields', () => {
    it('extracts and normalises only the comparable subset', () => {
        const fields = comparableFields({
            title: '  Widget PRO ', price: 19.999, description: 'ignored', currency: 'USD',
        });
        expect(fields).toEqual({ title: 'widget pro', price: '20', currency: 'usd' });
    });

    it('drops absent values', () => {
        expect(comparableFields({ title: '', price: null })).toEqual({});
    });
});

describe('resolveConsensus', () => {
    it('reports null agreement for a single-sourced entity', () => {
        const map = resolveConsensus([entry({ itemId: 'a', sourceName: 'google' })]);
        expect(map.get('a')).toEqual({ agreement: null, sourceCount: 1, independentSourceCount: 1 });
    });

    it('scores full agreement when two sources report identical fields', () => {
        const map = resolveConsensus([
            entry({ itemId: 'a', sourceName: 'google', fields: { title: 'widget pro', price: '19.99' } }),
            entry({ itemId: 'b', sourceName: 'golly', fields: { title: 'widget pro', price: '19.99' } }),
        ]);
        expect(map.get('a')!.agreement).toBe(100);
        expect(map.get('a')!.sourceCount).toBe(2);
    });

    it('reproduces the reference 2-of-3 disagreement (66%)', () => {
        // Two sources say G12345, one says G12346 — the majority view scores the
        // reference 66%, the odd one out the remaining third.
        const shared = { authority: 50, fields: { title: 'g12345' } };
        const map = resolveConsensus([
            entry({ itemId: 'a', sourceName: 's1', ...shared }),
            entry({ itemId: 'b', sourceName: 's2', ...shared }),
            entry({ itemId: 'c', sourceName: 's3', authority: 50, fields: { title: 'g12346' } }),
        ]);
        expect(map.get('a')!.agreement).toBeCloseTo(66.7, 0);
        expect(map.get('c')!.agreement).toBeCloseTo(33.3, 0);
        expect(map.get('c')!.sourceCount).toBe(3);
    });

    it('weights a high-authority source more heavily when sources disagree', () => {
        const map = resolveConsensus([
            entry({ itemId: 'mine', sourceName: 'me', authority: 10, fields: { title: 'a' } }),
            entry({ itemId: 'auth', sourceName: 'official', authority: 100, fields: { title: 'b' } }),
            entry({ itemId: 'weak', sourceName: 'blog', authority: 10, fields: { title: 'a' } }),
        ]);
        // Agreeing with a low-authority blog is worth little against an official
        // source; being the authoritative minority is a low score, not a zero.
        expect(map.get('mine')!.agreement).toBeLessThan(20);
        expect(map.get('auth')!.agreement).toBeGreaterThan(80);
    });

    it('awards existence corroboration when sources share no comparable field', () => {
        const map = resolveConsensus([
            entry({ itemId: 'a', sourceName: 'google', fields: { url: 'https://a' } }),
            entry({ itemId: 'b', sourceName: 'golly', fields: { price: '5' } }),
        ]);
        expect(map.get('a')!.agreement).toBeGreaterThan(70);
        expect(map.get('a')!.agreement).toBeLessThan(100);
    });

    it('discounts corroboration from non-independent sources', () => {
        const independent = resolveConsensus([
            entry({ itemId: 'a', sourceName: 's1', independent: true, fields: { title: 'x' } }),
            entry({ itemId: 'b', sourceName: 's2', independent: true, fields: { title: 'x' } }),
        ]);
        const correlated = resolveConsensus([
            entry({ itemId: 'a', sourceName: 's1', independent: false, fields: { title: 'x' } }),
            entry({ itemId: 'b', sourceName: 's2', independent: false, fields: { title: 'x' } }),
        ]);
        expect(correlated.get('a')!.agreement).toBeLessThan(independent.get('a')!.agreement!);
        expect(correlated.get('a')!.independentSourceCount).toBe(0);
    });

    it('pulls correlated evidence toward neutral, not toward zero', () => {
        // Perfect agreement from a correlated source must still read as
        // corroboration. Scaling toward zero instead would put it BELOW the
        // no-consensus baseline, i.e. agreement counting as evidence against.
        const agree = resolveConsensus([
            entry({ itemId: 'a', sourceName: 's1', independent: false, fields: { title: 'x' } }),
            entry({ itemId: 'b', sourceName: 's2', independent: false, fields: { title: 'x' } }),
        ]);
        expect(agree.get('a')!.agreement).toBeGreaterThan(NEUTRAL_SCORE);

        // And total disagreement from a correlated source must still read as a
        // problem — just a less damning one than from independent sources.
        const clash = resolveConsensus([
            entry({ itemId: 'a', sourceName: 's1', independent: false, fields: { title: 'x' } }),
            entry({ itemId: 'b', sourceName: 's2', independent: false, fields: { title: 'y' } }),
        ]);
        expect(clash.get('a')!.agreement).toBeLessThan(NEUTRAL_SCORE);
    });

    it('does not treat two records from the SAME source as corroboration', () => {
        const map = resolveConsensus([
            entry({ itemId: 'a', sourceName: 'google', fields: { title: 'x' } }),
            entry({ itemId: 'b', sourceName: 'google', fields: { title: 'x' } }),
        ]);
        expect(map.get('a')!.agreement).toBeNull();
        expect(map.get('a')!.sourceCount).toBe(1);
    });

    it('skips entries with an unusable name', () => {
        const map = resolveConsensus([entry({ itemId: 'a', sourceName: 'google', name: '   ' })]);
        expect(map.size).toBe(0);
    });
});

describe('ConsensusCollector', () => {
    it('accumulates per search and resolves once', () => {
        const collector = new ConsensusCollector();
        collector.open('s1');
        collector.add('s1', [entry({ itemId: 'a', sourceName: 'google', fields: { title: 'x' } })]);
        collector.add('s1', [entry({ itemId: 'b', sourceName: 'golly', fields: { title: 'x' } })]);

        const resolved = collector.resolve('s1');
        expect(resolved.get('a')!.agreement).toBe(100);
        expect(resolved.get('b')!.agreement).toBe(100);
    });

    it('keeps searches isolated from one another', () => {
        const collector = new ConsensusCollector();
        collector.add('s1', [entry({ itemId: 'a', sourceName: 'google', fields: { title: 'x' } })]);
        collector.add('s2', [entry({ itemId: 'b', sourceName: 'golly', fields: { title: 'x' } })]);

        expect(collector.resolve('s1').get('a')!.agreement).toBeNull();
        expect(collector.resolve('s2').has('a')).toBe(false);
    });

    it('releases memory on clear so an abandoned search cannot leak', () => {
        const collector = new ConsensusCollector();
        collector.add('s1', [entry({ itemId: 'a', sourceName: 'google' })]);
        expect(collector.size).toBe(1);
        collector.clear('s1');
        expect(collector.size).toBe(0);
        expect(collector.resolve('s1').size).toBe(0);
    });

    it('resolves to an empty map for an unknown search', () => {
        expect(new ConsensusCollector().resolve('nope').size).toBe(0);
    });
});
