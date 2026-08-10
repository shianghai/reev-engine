/**
 * In-batch cross-source consensus.
 *
 * The item pipeline runs inside a worker, one endpoint at a time, so a worker
 * never sees another source's items — cross-source agreement cannot be a
 * pipeline stage. Instead the engine collects lightweight fingerprints from
 * every task in a search run and resolves them once all sources have reported.
 *
 * Scope is deliberately narrow: agreement between the sources present in ONE
 * search run, grouped by normalised entity name. This is corroboration
 * detection, not entity resolution — nothing is merged and no record `id`
 * changes.
 */

import type { ConsensusSignal } from './types.js';
import { clamp, round, NEUTRAL_SCORE } from './weights.js';

/** Fields worth comparing across sources. Cheap, widely populated, and meaningful when they differ. */
const COMPARABLE_FIELDS = [
    'title', 'name', 'url', 'price', 'currency', 'brand', 'manufacturer',
    'release_date', 'published_date', 'author', 'publisher', 'platform',
] as const;

/** Base score awarded when two sources found the same entity but share no comparable field. */
const EXISTENCE_BASE = 75;
/** Added per additional corroborating source, capped. */
const EXISTENCE_STEP = 5;
const EXISTENCE_MAX_BONUS = 15;

/**
 * Corroboration from non-independent sources is worth less — their errors
 * correlate, so two web results agreeing may just be one upstream mistake
 * repeated. Applied as a pull toward neutral rather than a scaling toward zero:
 * weak evidence should move the score less in EITHER direction. Scaling the raw
 * value instead would make perfect agreement from a correlated source score
 * BELOW having no consensus data at all — corroboration reading as evidence
 * against, which is plainly wrong.
 */
const NON_INDEPENDENT_DISCOUNT = 0.85;

/** Shrinks a score toward neutral by `1 - weight`. */
function towardNeutral(score: number, weight: number): number {
    return NEUTRAL_SCORE + (score - NEUTRAL_SCORE) * weight;
}

/** One source's view of one entity. */
export interface ConsensusEntry {
    /** The persisted record's `id`, so the resolved signal can be written back. */
    itemId: string;
    /** Display name used for grouping (pre-normalisation). */
    name: string;
    sourceName: string;
    authority: number;
    independent: boolean;
    /** The record's comparable field values. */
    fields: Record<string, unknown>;
}

/**
 * Groups entities by name for agreement detection. Conservative on purpose:
 * lowercase, strip punctuation, collapse whitespace. Nothing fuzzier — a false
 * match would manufacture a disagreement that does not exist.
 */
export function normaliseKey(name: string): string {
    return name
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Normalises a value for equality comparison across sources. */
function normaliseValue(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') {
        const t = value.trim().toLowerCase();
        return t.length > 0 ? t : null;
    }
    if (typeof value === 'number') return Number.isFinite(value) ? String(round(value, 2)) : null;
    if (typeof value === 'boolean') return String(value);
    return null;
}

/** Extracts the comparable subset of a record, for the collector to carry. */
export function comparableFields(data: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const field of COMPARABLE_FIELDS) {
        const v = normaliseValue(data[field]);
        if (v !== null) out[field] = v;
    }
    return out;
}

/**
 * Scores one entry against the rest of its group.
 *
 * Agreement is the share of total authority — **including the entry's own vote**
 * — that holds the entry's value, averaged over the fields the sources share.
 * Counting the entry's own authority matters: an authoritative registry
 * outvoted by two low-authority blogs is the minority view, not simply wrong,
 * and should not collapse to zero the way a bare "fraction of others agreeing"
 * formulation would.
 *
 * Where sources share no comparable field, the fact that they independently
 * found the same entity is itself weak corroboration, scored from
 * {@link EXISTENCE_BASE}.
 */
function scoreEntry(entry: ConsensusEntry, group: ConsensusEntry[]): number {
    const others = group.filter((e) => e.sourceName !== entry.sourceName);
    if (others.length === 0) return EXISTENCE_BASE;

    const ownWeight = Math.max(1, entry.authority);
    let matchedWeight = 0;
    let comparableWeight = 0;

    for (const field of Object.keys(entry.fields)) {
        const mine = entry.fields[field];
        const contenders = others.filter((o) => field in o.fields);
        if (contenders.length === 0) continue;

        // The entry always votes for its own value.
        matchedWeight += ownWeight;
        comparableWeight += ownWeight;

        for (const other of contenders) {
            const weight = Math.max(1, other.authority);
            comparableWeight += weight;
            if (other.fields[field] === mine) matchedWeight += weight;
        }
    }

    if (comparableWeight === 0) {
        const distinctOthers = new Set(others.map((e) => e.sourceName)).size;
        return clamp(EXISTENCE_BASE + Math.min(distinctOthers * EXISTENCE_STEP, EXISTENCE_MAX_BONUS));
    }

    return clamp((matchedWeight / comparableWeight) * 100);
}

/**
 * Resolves a flat list of entries into a per-item consensus signal.
 *
 * Items whose entity only one source saw get `agreement: null` — the factor is
 * renormalised away by the scorer rather than counted as a disagreement.
 */
export function resolveConsensus(entries: ConsensusEntry[]): Map<string, ConsensusSignal> {
    const groups = new Map<string, ConsensusEntry[]>();
    for (const entry of entries) {
        const key = normaliseKey(entry.name);
        if (key.length === 0) continue;
        const bucket = groups.get(key);
        if (bucket) bucket.push(entry);
        else groups.set(key, [entry]);
    }

    const out = new Map<string, ConsensusSignal>();

    for (const group of groups.values()) {
        const sources = new Set(group.map((e) => e.sourceName));
        const independentSources = new Set(group.filter((e) => e.independent).map((e) => e.sourceName));

        // A single source is not corroboration, and not a disagreement either.
        if (sources.size < 2) {
            for (const entry of group) {
                out.set(entry.itemId, {
                    agreement: null,
                    sourceCount: 1,
                    independentSourceCount: independentSources.size,
                });
            }
            continue;
        }

        const confidence = independentSources.size >= 2 ? 1 : NON_INDEPENDENT_DISCOUNT;

        for (const entry of group) {
            out.set(entry.itemId, {
                agreement: round(clamp(towardNeutral(scoreEntry(entry, group), confidence))),
                sourceCount: sources.size,
                independentSourceCount: independentSources.size,
            });
        }
    }

    return out;
}

/**
 * Rebuilds consensus entries from already-scored documents.
 *
 * The worker attaches fingerprints to each batch, but those only survive an
 * in-process hand-off. Where results reach a consumer over the event bus (the
 * direct-search API, which runs in a different process from the engine), every
 * input is still recoverable from the documents themselves — `name`,
 * `sourceName`, `itemInfo`, and the authority/independence recorded in
 * `quality.factors`.
 */
export function consensusEntriesFromDocs(
    docs: Array<Record<string, unknown>>,
): ConsensusEntry[] {
    const entries: ConsensusEntry[] = [];

    for (const doc of docs) {
        const name = typeof doc['name'] === 'string' ? doc['name'] : '';
        const sourceName = typeof doc['sourceName'] === 'string' ? doc['sourceName'] : '';
        const itemId = typeof doc['id'] === 'string' ? doc['id'] : '';
        if (!name || !sourceName || !itemId) continue;

        const factors = (doc['quality'] as { factors?: Record<string, unknown> } | undefined)?.factors ?? {};
        const itemInfo = (doc['itemInfo'] && typeof doc['itemInfo'] === 'object'
            ? doc['itemInfo']
            : doc) as Record<string, unknown>;

        entries.push({
            itemId,
            name,
            sourceName,
            authority: typeof factors['sourceAuthority'] === 'number' ? factors['sourceAuthority'] : 20,
            independent: factors['sourceIndependent'] === true,
            fields: comparableFields(itemInfo),
        });
    }

    return entries;
}

/**
 * Accumulates entries per `searchId` while a search fans out, then resolves
 * them once every source has reported.
 *
 * Entries are dropped with {@link clear} alongside the engine's existing
 * per-search cleanup, so an abandoned search cannot leak memory.
 */
export class ConsensusCollector {
    private readonly bySearch = new Map<string, ConsensusEntry[]>();

    /** Opens a bucket for a search. Idempotent. */
    open(searchId: string): void {
        if (!this.bySearch.has(searchId)) this.bySearch.set(searchId, []);
    }

    add(searchId: string, entries: ConsensusEntry[]): void {
        if (entries.length === 0) return;
        const bucket = this.bySearch.get(searchId);
        if (bucket) bucket.push(...entries);
        else this.bySearch.set(searchId, [...entries]);
    }

    /** Resolved signals for a search, keyed by item id. Empty when nothing was collected. */
    resolve(searchId: string): Map<string, ConsensusSignal> {
        const entries = this.bySearch.get(searchId);
        if (!entries || entries.length === 0) return new Map();
        return resolveConsensus(entries);
    }

    clear(searchId: string): void {
        this.bySearch.delete(searchId);
    }

    /** Number of searches currently being tracked. Diagnostics only. */
    get size(): number {
        return this.bySearch.size;
    }
}
