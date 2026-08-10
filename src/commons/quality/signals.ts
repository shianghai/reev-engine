/**
 * Record-level signal extraction — turns one item's payload into the
 * Completeness / Validity / internal-Consistency inputs the scorers consume.
 *
 * Field expectations come from the category schemas already registered in
 * `schema_registry`. Those schemas declare no `required` flags, so required
 * fields are expressed here as **groups**: a group is satisfied when any of its
 * members is present (`title` OR `name`; `url` OR `website_url` OR …). That
 * matches how the sources actually vary without inventing per-source rules.
 */

import type { Schema } from 'mongoose';
import schemaRegistry from '../schemas/schema_registry.js';
import type { CategoryKey } from '../types/ai.js';
import type {
    CompletenessSignal,
    InternalConsistencySignal,
    ValiditySignal,
} from './types.js';

/** A required-field group: satisfied when ANY member is present. */
type RequiredGroup = string[];

/** Groups applied to every category, filtered to fields the schema declares. */
const BASE_REQUIRED: RequiredGroup[] = [
    ['title', 'name'],
    ['description'],
    ['url', 'website_url', 'profile_url', 'post_url', 'source_url'],
];

/** Extra required groups for categories where more is genuinely expected. */
const CATEGORY_REQUIRED: Record<string, RequiredGroup[]> = {
    product: [['price'], ['image_url', 'images', 'thumbnail_url'], ['brand', 'manufacturer']],
    fashion_item: [['price'], ['image_url', 'images', 'thumbnail_url'], ['brand']],
    movie: [['release_date'], ['image_url']],
    tv_show: [['release_date'], ['image_url']],
    video_game: [['release_date'], ['image_url']],
    book: [['author', 'authors'], ['image_url']],
    news_article: [['published_date'], ['author', 'authors', 'source_name']],
    person: [['image_url']],
    athlete: [['image_url']],
    restaurant: [['address', 'location', 'city']],
    hotel: [['address', 'location', 'city']],
    place: [['address', 'location', 'city']],
    real_estate: [['price'], ['address', 'location', 'city']],
    job_listing: [['location', 'city']],
};

/** Categories with no registered schema score against this many nominal fields. */
const UNREGISTERED_OPTIONAL_BASELINE = 8;

// ─── Presence ────────────────────────────────────────────────────────────────

/** A field counts as present when it holds real content — not `''`, `[]` or `null`. */
export function isPresent(value: unknown): boolean {
    if (value === null || value === undefined) return false;
    if (typeof value === 'string') return value.trim().length > 0;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value === 'object') return Object.keys(value as object).length > 0;
    return true;
}

/** Top-level field names a category schema declares (nested paths collapse to their root). */
function schemaFieldNames(schema: Schema): Set<string> {
    const names = new Set<string>();
    for (const key of Object.keys(schema.paths)) {
        if (key === '_id' || key === '__v') continue;
        const dot = key.indexOf('.');
        names.add(dot === -1 ? key : key.slice(0, dot));
    }
    return names;
}

function registryEntry(category: string) {
    return schemaRegistry[category as CategoryKey];
}

// ─── Completeness ────────────────────────────────────────────────────────────

/**
 * Required groups for a category, narrowed to fields the schema actually has,
 * so a category without (say) `price` is never penalised for lacking one.
 */
export function requiredGroupsFor(category: string): RequiredGroup[] {
    const entry = registryEntry(category);
    const groups = [...BASE_REQUIRED, ...(CATEGORY_REQUIRED[category] ?? [])];
    if (!entry) return groups;

    const fields = schemaFieldNames(entry.schema);
    return groups
        .map((group) => group.filter((f) => fields.has(f)))
        .filter((group) => group.length > 0);
}

export function computeCompletenessSignal(
    data: Record<string, unknown>,
    category: string,
): CompletenessSignal {
    const groups = requiredGroupsFor(category);
    const requiredTotal = groups.length;
    const requiredPresent = groups.filter((group) => group.some((f) => isPresent(data[f]))).length;

    const entry = registryEntry(category);
    const requiredMembers = new Set(groups.flat());

    if (!entry) {
        // Unregistered category (e.g. `inferenced`): score against the keys the
        // record actually carries, against a nominal expected breadth.
        const populated = Object.keys(data).filter((k) => !k.startsWith('_') && isPresent(data[k])).length;
        return {
            requiredPresent,
            requiredTotal,
            optionalPresent: Math.min(populated, UNREGISTERED_OPTIONAL_BASELINE),
            optionalTotal: UNREGISTERED_OPTIONAL_BASELINE,
        };
    }

    const optionalFields = [...schemaFieldNames(entry.schema)].filter((f) => !requiredMembers.has(f));
    const optionalPresent = optionalFields.filter((f) => isPresent(data[f])).length;

    return {
        requiredPresent,
        requiredTotal,
        optionalPresent,
        optionalTotal: optionalFields.length,
    };
}

// ─── Validity ────────────────────────────────────────────────────────────────

const URL_FIELD = /_url$|^url$/;
const DATE_FIELD = /_date$|^year$/;
const COUNT_FIELD = /_count$|^price$|^sale_price$|^shipping_cost$|^word_count$|^runtime|^duration/;

/** Date fields where a future value is impossible, not merely unusual. */
const NO_FUTURE_DATE = new Set(['birth_date', 'date_of_birth', 'founded_date', 'published_date']);

const MAX_HUMAN_AGE_YEARS = 130;

function parseDate(value: unknown): number | null {
    if (typeof value === 'number') {
        // A bare year.
        if (value > 1000 && value < 3000) return Date.UTC(value, 0, 1);
        return null;
    }
    if (typeof value !== 'string' || value.trim().length === 0) return null;
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : null;
}

function isUrlLike(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    try {
        const u = new URL(value);
        return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
        return false;
    }
}

/** Mongoose path instance for a field, if the category declares one. */
function declaredType(schema: Schema | undefined, field: string): string | undefined {
    if (!schema) return undefined;
    const path = schema.paths[field] as { instance?: string } | undefined;
    return path?.instance;
}

function matchesDeclaredType(instance: string | undefined, value: unknown): boolean {
    switch (instance) {
        case 'String': return typeof value === 'string';
        case 'Number': return typeof value === 'number' && Number.isFinite(value);
        case 'Boolean': return typeof value === 'boolean';
        case 'Date': return parseDate(value) !== null;
        case 'Array': return Array.isArray(value);
        // Mixed / ObjectId / unknown: nothing to assert.
        default: return true;
    }
}

/**
 * Runs schema-type, format and range checks over the populated fields.
 * `hardFailures` collects impossible values, which zero the attribute outright.
 */
export function computeValiditySignal(
    data: Record<string, unknown>,
    category: string,
    now = Date.now(),
): ValiditySignal {
    const entry = registryEntry(category);
    const schema = entry?.schema;
    const hardFailures: string[] = [];
    let rulesPassed = 0;
    let rulesTotal = 0;

    const check = (name: string, ok: boolean, hard = false): void => {
        rulesTotal++;
        if (ok) rulesPassed++;
        else if (hard) hardFailures.push(name);
    };

    for (const [field, value] of Object.entries(data)) {
        if (field.startsWith('_') || !isPresent(value)) continue;

        const instance = declaredType(schema, field);
        if (instance) check(`type:${field}`, matchesDeclaredType(instance, value));

        if (URL_FIELD.test(field)) {
            check(`url:${field}`, isUrlLike(value));
        }

        if (DATE_FIELD.test(field)) {
            const ms = parseDate(value);
            check(`date:${field}`, ms !== null);
            if (ms !== null && NO_FUTURE_DATE.has(field)) {
                check(`future:${field}`, ms <= now, true);
            }
            if (ms !== null && (field === 'birth_date' || field === 'date_of_birth')) {
                const ageYears = (now - ms) / (365.25 * 24 * 3_600_000);
                check(`plausible_age:${field}`, ageYears <= MAX_HUMAN_AGE_YEARS, true);
            }
        }

        if (COUNT_FIELD.test(field) && typeof value === 'number') {
            check(`non_negative:${field}`, value >= 0, true);
        }

        if (field === 'rating' && typeof value === 'number') {
            check('rating_range', value >= 0 && value <= 100);
        }

        if (field === 'latitude' && typeof value === 'number') {
            check('latitude_range', value >= -90 && value <= 90, true);
        }
        if (field === 'longitude' && typeof value === 'number') {
            check('longitude_range', value >= -180 && value <= 180, true);
        }

        // Enum conformance, where the schema declares one.
        const enumValues = (schema?.paths[field] as { options?: { enum?: unknown[] } } | undefined)?.options?.enum;
        if (Array.isArray(enumValues) && enumValues.length > 0) {
            check(`enum:${field}`, enumValues.includes(value));
        }
    }

    return { rulesPassed, rulesTotal, hardFailures };
}

// ─── Internal consistency ────────────────────────────────────────────────────

/** Field pairs where the first must not postdate the second. */
const DATE_ORDER_PAIRS: Array<[string, string]> = [
    ['start_date', 'end_date'],
    ['release_date', 'updated_date'],
    ['published_date', 'updated_date'],
];

/**
 * Checks a record against itself: contradictory pairs, values that require a
 * companion field, and counts that cannot coexist.
 */
export function computeInternalConsistencySignal(
    data: Record<string, unknown>,
): InternalConsistencySignal {
    let rulesPassed = 0;
    let rulesTotal = 0;

    const check = (ok: boolean): void => {
        rulesTotal++;
        if (ok) rulesPassed++;
    };

    for (const [earlier, later] of DATE_ORDER_PAIRS) {
        if (isPresent(data[earlier]) && isPresent(data[later])) {
            const a = parseDate(data[earlier]);
            const b = parseDate(data[later]);
            if (a !== null && b !== null) check(a <= b);
        }
    }

    // A price with no currency cannot be interpreted.
    if (isPresent(data['price']) || isPresent(data['sale_price'])) {
        check(isPresent(data['currency']));
    }

    // A sale price above the list price contradicts itself.
    if (typeof data['price'] === 'number' && typeof data['sale_price'] === 'number') {
        check(data['sale_price'] <= data['price']);
    }

    // A rating with no ratings behind it is unsupported.
    if (isPresent(data['rating']) && 'rating_count' in data) {
        check(typeof data['rating_count'] === 'number' && data['rating_count'] > 0);
    }

    // Coordinates come as a pair or not at all.
    if (isPresent(data['latitude']) || isPresent(data['longitude'])) {
        check(isPresent(data['latitude']) && isPresent(data['longitude']));
    }

    // A video flag with no video URL contradicts itself.
    if (data['has_video'] === true) {
        check(isPresent(data['video_url']));
    }

    return { rulesPassed, rulesTotal };
}

// ─── Convenience ─────────────────────────────────────────────────────────────

export interface RecordSignals {
    completeness: CompletenessSignal;
    validity: ValiditySignal;
    internalConsistency: InternalConsistencySignal;
}

/** Computes all three record-level signals in one pass. */
export function computeRecordSignals(
    data: Record<string, unknown>,
    category: string,
    now = Date.now(),
): RecordSignals {
    return {
        completeness: computeCompletenessSignal(data, category),
        validity: computeValiditySignal(data, category, now),
        internalConsistency: computeInternalConsistencySignal(data),
    };
}
