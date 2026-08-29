import mongoose, { type Schema } from 'mongoose';
import { getSchemaData } from './schema_utils.js';
import logger from './logger.js';
import schemaRegistry from '../schemas/schema_registry.js';
import { INFERENCED_CATEGORY, INFERENCED_FALLBACK_CATEGORY } from '../plugins/manifest_validator.js';
import { PIPELINE_FIELDS } from '../pipeline/types.js';
import type { TrustScoreConfig, SchemaMapperEntry } from '../types/config.js';
import type { DbItemProps, CachedPhrase, ParsedApiResponse } from '../types/engine.js';
import type { EntityStatus, Relationship } from '../types/entity.js';
import type PhraseCache from '../classes/phrase_cache.js';
import type { CategoryKey } from '../types/ai.js';
import { computeQuality, toLegacyTrustScore } from '../quality/compute_quality.js';
import { resolveSourceProfile } from '../quality/tier_defaults.js';
import { computeRecordSignals } from '../quality/signals.js';
import { ageHoursSince } from '../quality/scorers/timeliness.js';
import { comparableFields, type ConsensusEntry } from '../quality/consensus.js';
import type { QualityScores, ReviewInfo } from '../quality/types.js';
import { config } from '../config.js';

// ─── Interfaces ──────────────────────────────────────────────────────────────

interface SaveResponseResult {
    current_page: number;
    total_pages: number;
    /** Fingerprints for the engine's cross-source consensus pass. */
    consensusEntries: ConsensusEntry[];
}

interface EnrichedResult extends Record<string, unknown> {
    _extractedData?: Record<string, unknown>;
    _classifiedCategory?: string;
    _aiContext?: {
        ai_relevance_score?: number;
        ai_content_quality?: string;
        [key: string]: unknown;
    };
}

interface BuildReevItemResult {
    id: string;
    category: string;
    /** Legacy 0–10 column, derived from `quality.overall`. */
    trustScore: number;
    /** Provenance tier of the source, preserved verbatim. */
    trustTier: string;
    /** Whether AI extraction produced this record's fields. */
    enriched: boolean;
    quality: QualityScores;
    review: ReviewInfo;
    fetchedAt: Date;
    /** Comparable field values, for the engine's cross-source consensus pass. */
    consensusFields: Record<string, unknown>;
    schemaData: Record<string, unknown>;
    cleanDbProps: Omit<DbItemProps, 'trustScore'>;
    // ── Entity / knowledge-graph fields (from the pipeline transport fields) ──
    name?: string;
    subcategory?: string;
    /** AI classification confidence (0–1). Absent for deterministic sources. */
    confidence?: number | undefined;
    status: EntityStatus;
    canonicalName: string | null;
    aliases: string[];
    relationships: Relationship[];
}

/** Trimmed non-empty string, else undefined. */
function cleanStr(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const t = value.trim();
    return t.length > 0 ? t : undefined;
}

/**
 * Lifts the pipeline's transport fields (`_name`, `_subcategory`, …) off a raw
 * item onto top-level entity columns. Falls back to `schemaData.name` for the
 * display name so config-mapped `name` still lands even if a stage didn't run.
 *
 * `confidence` stays `undefined` when no extraction ran. It used to default to
 * a perfect 1, which made every deterministic record look maximally confident
 * and let the factor dominate the accuracy blend; absent means "not
 * applicable", and the scorer renormalises around it.
 */
function extractEntityFields(
    item: Record<string, unknown>,
    schemaData: Record<string, unknown>,
): Pick<BuildReevItemResult, 'name' | 'subcategory' | 'confidence' | 'status' | 'canonicalName' | 'aliases' | 'relationships'> {
    const status = item[PIPELINE_FIELDS.status];
    const confidence = item[PIPELINE_FIELDS.confidence];
    return {
        name: cleanStr(item[PIPELINE_FIELDS.name]) ?? cleanStr(schemaData['name']),
        subcategory: cleanStr(item[PIPELINE_FIELDS.subcategory]),
        confidence: typeof confidence === 'number' ? confidence : undefined,
        status: (status === 'needs_review' || status === 'unknown' || status === 'ok') ? status : 'ok',
        canonicalName: cleanStr(item[PIPELINE_FIELDS.canonicalName]) ?? null,
        aliases: Array.isArray(item[PIPELINE_FIELDS.aliases]) ? (item[PIPELINE_FIELDS.aliases] as string[]) : [],
        relationships: Array.isArray(item[PIPELINE_FIELDS.relationships]) ? (item[PIPELINE_FIELDS.relationships] as Relationship[]) : [],
    };
}

// ─── validateExtractedData ───────────────────────────────────────────────────

/**
 * Validates AI-extracted data against the Mongoose schema for the given category.
 * Strips fields not defined in the schema to prevent polluting the database.
 * Returns the original data as-is if the category has no registered schema.
 */
function validateExtractedData(
    data: Record<string, unknown>,
    category: string,
): Record<string, unknown> {
    const entry = schemaRegistry[category as CategoryKey];
    if (!entry) return data;

    const schemaPaths = new Set(
        Object.keys(entry.schema.paths).filter(k => k !== '_id' && k !== '__v'),
    );

    // Also include top-level keys for nested paths (e.g. 'location.lat' → 'location')
    for (const path of schemaPaths) {
        const dot = path.indexOf('.');
        if (dot !== -1) schemaPaths.add(path.slice(0, dot));
    }

    const validated: Record<string, unknown> = {};
    let stripped = 0;

    for (const [key, value] of Object.entries(data)) {
        // Always keep AI context metadata
        if (key === '_aiContext') {
            validated[key] = value;
            continue;
        }

        if (schemaPaths.has(key)) {
            validated[key] = value;
        } else {
            stripped++;
        }
    }

    if (stripped > 0) {
        logger.debug({ category, stripped }, 'Stripped unknown fields from AI-extracted data');
    }

    return validated;
}

// ─── buildReevItem ───────────────────────────────────────────────────────────

export interface BuildReevItemOptions {
    /** Human review state to score against. Defaults to unreviewed. */
    review?: ReviewInfo | undefined;
    /** When the data was retrieved. Defaults to now. */
    fetchedAt?: Date | undefined;
    /** Named quality weight profile. Defaults to the configured one. */
    profile?: string | undefined;
    /**
     * The item already arrives in its final shape (a custom plugin transformer
     * produced it), so `itemInfo` is taken from the item verbatim rather than
     * re-derived through the `schemaMapper`. Without this, running the mapper
     * over transformer output silently discards every field the mapper doesn't
     * name — e.g. the grouped `variants` map golly's transformer exists to build.
     */
    preserveItemShape?: boolean | undefined;
}

/**
 * The item minus the pipeline's underscore-prefixed transport fields — those
 * are lifted onto top-level document columns by {@link extractEntityFields} and
 * must not leak into `itemInfo`.
 */
function withoutTransportFields(item: Record<string, unknown>): Record<string, unknown> {
    const transport = new Set<string>(Object.values(PIPELINE_FIELDS));
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(item)) {
        if (!transport.has(key)) out[key] = value;
    }
    return out;
}

/**
 * Constructs a ReevItem from a single result, including its full quality score.
 *
 * Scoring runs for EVERY source, not just AI-enriched ones — a deterministic
 * source's completeness, validity and freshness are just as measurable. The
 * consensus factor is left unset here: a worker only ever sees one endpoint's
 * results, so cross-source agreement is resolved later by the engine (see
 * `quality/consensus.ts`).
 */
export function buildReevItem(
    item: EnrichedResult,
    dbItemProps: DbItemProps,
    _idProps: string[],
    schemaMapper: SchemaMapperEntry[],
    opts: BuildReevItemOptions = {},
): BuildReevItemResult {
    const apiTrustScore: TrustScoreConfig = dbItemProps.trustScore ?? {
        source: 5.0,
        aiEnriched: 8.0,
        tier: 'unknown',
    };

    // Resolve the category the record is actually STORED under, before any
    // field shaping — the schema that validates `itemInfo` and the category
    // column have to agree.
    //
    // An `inferenced` endpoint defers its category to runtime AI
    // classification. When that produces nothing (AI disabled, crawl failed,
    // provider error), the sentinel must not be persisted as if it were a real
    // category: it backs no schema, so `itemInfo` would go unvalidated and the
    // record would be the only kind in the collection whose `category` no
    // consumer can resolve. Fall back to the generic web-page category instead.
    const classifiedCategory = cleanStr(item._classifiedCategory);
    const inferenceFailed = dbItemProps.category === INFERENCED_CATEGORY && !classifiedCategory;
    const itemCategory = classifiedCategory
        ?? (inferenceFailed ? INFERENCED_FALLBACK_CATEGORY : dbItemProps.category);

    let schemaData: Record<string, unknown>;
    let enriched = false;

    if (item._extractedData) {
        schemaData = validateExtractedData({ ...item._extractedData }, itemCategory);

        if (item._aiContext) {
            schemaData['_aiContext'] = item._aiContext;
            enriched = true;
        }
    } else if (opts.preserveItemShape) {
        // A custom transformer already shaped this item — keep it verbatim.
        schemaData = withoutTransportFields(item);
    } else {
        // No AI fields — build `itemInfo` from the endpoint's schemaMapper.
        schemaData = getSchemaData(item, schemaMapper);

        // Only when we fell back from `inferenced`: hold the mapped fields to
        // the same schema the AI path is held to, so an unclassified result is
        // shaped exactly like a classified one. Deterministic sources keep
        // their mapper output verbatim — their manifests are validated against
        // their declared category up front, and silently stripping fields here
        // would be data loss for a case the operator already signed off on.
        if (inferenceFailed) schemaData = validateExtractedData(schemaData, itemCategory);
    }

    const entityFields = extractEntityFields(item, schemaData);
    const fetchedAt = opts.fetchedAt ?? new Date();
    const review: ReviewInfo = opts.review ?? { state: 'unreviewed' };

    // `aiEnriched` raises the source's baseline only when AI actually produced
    // the fields; the declared provenance tier is preserved either way.
    const source = resolveSourceProfile(apiTrustScore, { enriched });
    const signals = computeRecordSignals(schemaData, itemCategory, fetchedAt.getTime());

    const quality = computeQuality({
        source,
        review,
        extractionConfidence: entityFields.confidence,
        consensus: null, // resolved by the engine once every source has reported
        completeness: signals.completeness,
        validity: signals.validity,
        internalConsistency: signals.internalConsistency,
        ageHours: ageHoursSince(fetchedAt),
    }, { profile: opts.profile ?? config.QUALITY_PROFILE });

    const id = constructId({ ...item, ...dbItemProps }, _idProps);
    const { trustScore: _ts, ...cleanDbProps } = dbItemProps;

    return {
        id,
        category: itemCategory,
        trustScore: toLegacyTrustScore(quality.overall),
        trustTier: apiTrustScore.tier,
        enriched,
        quality,
        review,
        fetchedAt,
        consensusFields: comparableFields(schemaData),
        schemaData,
        cleanDbProps,
        ...entityFields,
    };
}

// ─── buildReevDocuments ──────────────────────────────────────────────────────

/** A fully-scored record, in the shape persisted to Mongo. */
export type ReevDocument = Record<string, unknown> & {
    id: string;
    trustScore: number;
    quality: QualityScores;
};

export interface BuiltBatch {
    docs: ReevDocument[];
    /** Per-item fingerprints for the engine's cross-source consensus pass. */
    consensusEntries: ConsensusEntry[];
}

/**
 * Scores and shapes a batch of parsed results into persisted-document form.
 *
 * Shared by the persist path and the live/direct path so both produce the SAME
 * scored shape. The live path previously returned raw parsed items with no
 * score at all, forcing controllers to invent one from the manifest.
 */
export function buildReevDocuments(
    results: Record<string, unknown>[],
    dbItemProps: DbItemProps,
    _idProps: string[],
    schemaMapper: SchemaMapperEntry[],
    opts: BuildReevItemOptions & { sourceAuthority?: number; sourceIndependent?: boolean } = {},
): BuiltBatch {
    const docs: ReevDocument[] = [];
    const consensusEntries: ConsensusEntry[] = [];

    const profile = resolveSourceProfile(dbItemProps.trustScore);

    for (const value of results) {
        const built = buildReevItem(value as EnrichedResult, dbItemProps, _idProps, schemaMapper, opts);

        docs.push({
            id: built.id,
            ...built.cleanDbProps,
            category: built.category,
            trustScore: built.trustScore,
            trustTier: built.trustTier,
            enriched: built.enriched,
            quality: built.quality,
            review: built.review,
            fetchedAt: built.fetchedAt,
            itemInfo: { ...built.schemaData },
            schema: built.schemaData ? Object.keys(built.schemaData) : [],
            // ── Entity / knowledge-graph fields ──
            name: built.name,
            subcategory: built.subcategory,
            confidence: built.confidence,
            status: built.status,
            canonicalName: built.canonicalName,
            aliases: built.aliases,
            relationships: built.relationships,
        });

        // Only records with a usable display name can be grouped for consensus.
        if (built.name) {
            consensusEntries.push({
                itemId: built.id,
                name: built.name,
                sourceName: dbItemProps.sourceName,
                authority: opts.sourceAuthority ?? profile.authority,
                independent: opts.sourceIndependent ?? profile.independent,
                fields: built.consensusFields,
            });
        }
    }

    return { docs, consensusEntries };
}

// ─── updateCache ─────────────────────────────────────────────────────────────

async function updateCache(
    cacheInstance: PhraseCache,
    sourceEndpoint: string,
    searchPhrase: string,
    currentPage: number,
    totalPages: number,
): Promise<void> {
    const cache = await cacheInstance.getCache(sourceEndpoint);
    if (cache) {
        cache.cachedPhrases.set(searchPhrase, {
            lastPageQueried: currentPage,
            lastQueryDate: Date.now(),
            totalPages,
        });
        await cacheInstance.saveCache(cache);
    }
}

// ─── saveResponse ────────────────────────────────────────────────────────────

/**
 * Orchestrates persisting a batch of parsed API results.
 *
 * Uses `insertMany` with `ordered: false` for efficient batch writes.
 * Duplicates are silently skipped. Cache is updated on first successful save.
 */
export async function saveResponse(
    data: ParsedApiResponse,
    schema: Schema,
    _connection: unknown,
    _idProps: string[],
    dbItemProps: DbItemProps,
    cacheInstance: PhraseCache,
    schemaMapper: SchemaMapperEntry[],
    opts: BuildReevItemOptions = {},
): Promise<SaveResponseResult | undefined> {
    if (!Array.isArray(data.results) || data.results.length === 0) return undefined;

    if (!mongoose.models['reevitems']) mongoose.model('reevitems', schema);
    const model = mongoose.model<any>('reevitems');

    // Build + score all documents up-front
    const { docs, consensusEntries } = buildReevDocuments(
        data.results, dbItemProps, _idProps, schemaMapper, opts,
    );

    // Batch insert — ordered:false continues past duplicate key errors
    let savedCount = 0;
    try {
        const inserted = await model.insertMany(docs, { ordered: false });
        savedCount = inserted.length;
    } catch (err: unknown) {
        // MongoBulkWriteError: some docs may have been inserted despite duplicates
        const bulkErr = err as { insertedDocs?: unknown[] };
        if (Array.isArray(bulkErr.insertedDocs)) {
            savedCount = bulkErr.insertedDocs.length;
        } else {
            logger.error({ err }, 'Error in batch save');
            throw err;
        }
    }

    // Update cache if any new items were persisted
    if (savedCount > 0) {
        await updateCache(
            cacheInstance,
            dbItemProps.sourceEndpoint,
            dbItemProps.searchPhrase,
            data.currentPage,
            data.totalPages,
        );
    }

    return { current_page: data.currentPage, total_pages: data.totalPages, consensusEntries };
}

// ─── getPhraseCache ──────────────────────────────────────────────────────────

export async function getPhraseCache(
    cacheInstance: PhraseCache,
    endPointName: string,
    apiName: string,
    searchPhrase: string,
): Promise<import('../types/engine.js').PhraseEndpointCache | null> {
    let resultCache: import('../types/engine.js').PhraseEndpointCache | null = null;

    const cache = await cacheInstance.getCache(endPointName);

    if (cache !== null) {
        const cachedPhrase = cache.cachedPhrases.get(searchPhrase);
        if (cachedPhrase !== undefined) {
            resultCache = cache;
        } else {
            cache.cachedPhrases.set(searchPhrase, {
                lastPageQueried: 0,
                totalPages: 1,
                lastQueryDate: Date.now(),
            });
            const savedCache = await cacheInstance.saveCache(cache);
            resultCache = savedCache;
        }
    } else {
        const newCache: import('../types/engine.js').PhraseEndpointCache = {
            endPointId: endPointName,
            apiName,
            cachedPhrases: new Map<string, CachedPhrase>([
                [searchPhrase, {
                    totalPages: 1,
                    lastPageQueried: 0,
                    lastQueryDate: new Date(),
                }],
            ]),
        };
        const saved = await cacheInstance.saveCache(newCache);
        resultCache = saved;
    }

    return resultCache;
}

// ─── constructId ─────────────────────────────────────────────────────────────

export function constructId(data: Record<string, unknown>, _idProps: string[]): string {
    const _id: Record<string, unknown> = {};
    for (const prop of _idProps) {
        _id[prop] = data[prop];
    }
    // Replacer ensures deterministic key order for nested object values
    return JSON.stringify(_id, (_key, value: unknown) => {
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
            const obj = value as Record<string, unknown>;
            const sorted: Record<string, unknown> = {};
            for (const k of Object.keys(obj).sort()) {
                sorted[k] = obj[k];
            }
            return sorted;
        }
        return value;
    });
}

// ─── destructId ──────────────────────────────────────────────────────────────

export function destructId(id: string): Record<string, unknown> {
    return JSON.parse(id) as Record<string, unknown>;
}
