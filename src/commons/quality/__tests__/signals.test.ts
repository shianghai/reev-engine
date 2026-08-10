import { describe, it, expect, vi } from 'vitest';
import {
    isPresent,
    requiredGroupsFor,
    computeCompletenessSignal,
    computeValiditySignal,
    computeInternalConsistencySignal,
    computeRecordSignals,
} from '../signals.js';

vi.mock('../../utils/logger.js', () => ({
    default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const NOW = Date.UTC(2026, 0, 1);

describe('isPresent', () => {
    it('treats empty strings, arrays and objects as absent', () => {
        expect(isPresent('')).toBe(false);
        expect(isPresent('   ')).toBe(false);
        expect(isPresent([])).toBe(false);
        expect(isPresent({})).toBe(false);
        expect(isPresent(null)).toBe(false);
        expect(isPresent(undefined)).toBe(false);
    });

    it('treats real content as present, including 0 and false', () => {
        expect(isPresent('x')).toBe(true);
        expect(isPresent(0)).toBe(true);
        expect(isPresent(false)).toBe(true);
        expect(isPresent(['a'])).toBe(true);
    });

    it('treats NaN as absent', () => {
        expect(isPresent(NaN)).toBe(false);
    });
});

// ─── Completeness ────────────────────────────────────────────────────────────

describe('requiredGroupsFor', () => {
    it('narrows required groups to fields the category schema actually declares', () => {
        // GoogleSchema has title/description/url but no `price` or `brand`.
        const groups = requiredGroupsFor('google').flat();
        expect(groups).toContain('title');
        expect(groups).toContain('description');
        expect(groups).toContain('url');
        expect(groups).not.toContain('price');
    });

    it('adds category-specific expectations where the schema supports them', () => {
        const product = requiredGroupsFor('product').flat();
        expect(product).toContain('price');
        expect(product).toContain('brand');
    });
});

describe('computeCompletenessSignal', () => {
    it('satisfies a required group when any member is present', () => {
        // `title` OR `name` — a source supplying only `name` is not penalised.
        const withTitle = computeCompletenessSignal({ title: 'Widget', description: 'd', url: 'u' }, 'product');
        const withName = computeCompletenessSignal({ name: 'Widget', description: 'd', url: 'u' }, 'product');
        expect(withName.requiredPresent).toBe(withTitle.requiredPresent);
    });

    it('counts optional schema coverage separately from required', () => {
        const signal = computeCompletenessSignal(
            { title: 'Widget', description: 'd', url: 'https://x.test', price: 9, brand: 'Acme', image_url: 'i', color: 'red', sku: 'A1' },
            'product',
        );
        expect(signal.requiredPresent).toBe(signal.requiredTotal);
        expect(signal.optionalPresent).toBeGreaterThan(0);
        expect(signal.optionalTotal).toBeGreaterThan(signal.optionalPresent);
    });

    it('scores an unregistered category against a nominal breadth', () => {
        const signal = computeCompletenessSignal({ title: 'x', description: 'y' }, 'inferenced');
        expect(signal.optionalTotal).toBeGreaterThan(0);
        expect(signal.optionalPresent).toBeLessThanOrEqual(signal.optionalTotal);
    });

    it('ignores pipeline transport fields when counting an unregistered category', () => {
        const signal = computeCompletenessSignal({ title: 'x', _name: 'x', _status: 'ok' }, 'inferenced');
        expect(signal.optionalPresent).toBe(1);
    });
});

// ─── Validity ────────────────────────────────────────────────────────────────

describe('computeValiditySignal', () => {
    it('passes a clean record', () => {
        const signal = computeValiditySignal(
            { title: 'Widget', url: 'https://example.com/w', price: 19.99, rating: 80 },
            'product',
            NOW,
        );
        expect(signal.hardFailures).toEqual([]);
        expect(signal.rulesPassed).toBe(signal.rulesTotal);
    });

    it('flags a malformed URL as a soft failure', () => {
        const signal = computeValiditySignal({ title: 'W', url: 'not-a-url' }, 'product', NOW);
        expect(signal.rulesPassed).toBeLessThan(signal.rulesTotal);
        expect(signal.hardFailures).toEqual([]);
    });

    it('hard-fails a date of birth in the future', () => {
        const signal = computeValiditySignal({ name: 'X', birth_date: '2035-01-01' }, 'person', NOW);
        expect(signal.hardFailures).toContain('future:birth_date');
    });

    it('hard-fails an implausible human age', () => {
        const signal = computeValiditySignal({ name: 'X', birth_date: '1500-01-01' }, 'person', NOW);
        expect(signal.hardFailures).toContain('plausible_age:birth_date');
    });

    it('hard-fails a negative price', () => {
        const signal = computeValiditySignal({ title: 'W', price: -5 }, 'product', NOW);
        expect(signal.hardFailures).toContain('non_negative:price');
    });

    it('hard-fails out-of-range coordinates', () => {
        const signal = computeValiditySignal({ name: 'P', latitude: 200, longitude: 0 }, 'place', NOW);
        expect(signal.hardFailures).toContain('latitude_range');
    });

    it('checks declared enum membership', () => {
        const bad = computeValiditySignal({ title: 'x', ai_sentiment: 'ecstatic' }, 'google', NOW);
        const good = computeValiditySignal({ title: 'x', ai_sentiment: 'positive' }, 'google', NOW);
        expect(bad.rulesPassed).toBeLessThan(bad.rulesTotal);
        expect(good.rulesPassed).toBe(good.rulesTotal);
    });

    it('checks declared field types', () => {
        const signal = computeValiditySignal({ title: 'x', has_video: 'yes' }, 'google', NOW);
        expect(signal.rulesPassed).toBeLessThan(signal.rulesTotal);
    });

    it('skips transport fields and absent values', () => {
        const signal = computeValiditySignal({ _name: 'x', title: '', url: null }, 'google', NOW);
        expect(signal.rulesTotal).toBe(0);
    });

    it('produces no rules for an unregistered category with no conventional fields', () => {
        const signal = computeValiditySignal({ arbitrary: 'value' }, 'inferenced', NOW);
        expect(signal.rulesTotal).toBe(0);
    });
});

// ─── Internal consistency ────────────────────────────────────────────────────

describe('computeInternalConsistencySignal', () => {
    it('flags a price with no currency', () => {
        const bad = computeInternalConsistencySignal({ price: 10 });
        expect(bad.rulesPassed).toBe(0);
        expect(bad.rulesTotal).toBe(1);

        const good = computeInternalConsistencySignal({ price: 10, currency: 'USD' });
        expect(good.rulesPassed).toBe(1);
    });

    it('flags a sale price above the list price', () => {
        const signal = computeInternalConsistencySignal({ price: 10, sale_price: 20, currency: 'USD' });
        expect(signal.rulesPassed).toBeLessThan(signal.rulesTotal);
    });

    it('flags an inverted date range', () => {
        const signal = computeInternalConsistencySignal({
            start_date: '2026-06-01', end_date: '2026-01-01',
        });
        expect(signal.rulesPassed).toBe(0);
        expect(signal.rulesTotal).toBe(1);
    });

    it('flags a half-populated coordinate pair', () => {
        const signal = computeInternalConsistencySignal({ latitude: 10 });
        expect(signal.rulesPassed).toBe(0);
    });

    it('flags has_video with no video url', () => {
        expect(computeInternalConsistencySignal({ has_video: true }).rulesPassed).toBe(0);
        expect(computeInternalConsistencySignal({ has_video: true, video_url: 'https://v' }).rulesPassed).toBe(1);
    });

    it('checks nothing when no rule applies', () => {
        expect(computeInternalConsistencySignal({ title: 'x' })).toEqual({ rulesPassed: 0, rulesTotal: 0 });
    });
});

describe('computeRecordSignals', () => {
    it('returns all three signals in one pass', () => {
        const signals = computeRecordSignals(
            { title: 'Widget', description: 'A widget', url: 'https://example.com', price: 9, currency: 'USD', brand: 'Acme', image_url: 'https://i.test/x.png' },
            'product',
            NOW,
        );
        expect(signals.completeness.requiredPresent).toBe(signals.completeness.requiredTotal);
        expect(signals.validity.hardFailures).toEqual([]);
        expect(signals.internalConsistency.rulesPassed).toBe(signals.internalConsistency.rulesTotal);
    });
});
