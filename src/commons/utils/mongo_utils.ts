import mongoose, { type Schema } from 'mongoose';
import { getSchemaData } from './schema_utils.js';
import logger from './logger.js';
import schemaRegistry from '../schemas/schema_registry.js';
import { PIPELINE_FIELDS } from '../pipeline/types.js';
import type { TrustScoreConfig, SchemaMapperEntry } from '../types/config.js';
import type { DbItemProps, CachedPhrase, ParsedApiResponse } from '../types/engine.js';
import type { EntityStatus, Relationship } from '../types/entity.js';
import type PhraseCache from '../classes/phrase_cache.js';
import type { CategoryKey } from '../types/ai.js';

// ─── Interfaces ──────────────────────────────────────────────────────────────

interface SaveResponseResult {
    current_page: number;
    total_pages: number;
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
    trustScore: number;
    trustTier: string;
    schemaData: Record<string, unknown>;
    cleanDbProps: Omit<DbItemProps, 'trustScore'>;
    // ── Entity / knowledge-graph fields (from the pipeline transport fields) ──
    name?: string;
    subcategory?: string;
    confidence: number;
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
        confidence: typeof confidence === 'number' ? confidence : 1,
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

/**
 * Constructs a ReevItem from a single result.
 * Handles AI-enriched vs schema-mapped data and trust score blending.
 */
export function buildReevItem(
    item: EnrichedResult,
    dbItemProps: DbItemProps,
    _idProps: string[],
    schemaMapper: SchemaMapperEntry[],
): BuildReevItemResult {
    const apiTrustScore: TrustScoreConfig = dbItemProps.trustScore ?? {
        source: 5.0,
        aiEnriched: 8.0,
        tier: 'unknown',
    };

    let schemaData: Record<string, unknown>;
    let itemCategory: string = dbItemProps.category;
    let finalTrustScore: number = apiTrustScore.source;
    let finalTrustTier: string = apiTrustScore.tier;

    if (item._extractedData) {
        schemaData = validateExtractedData(
            { ...item._extractedData },
            (item._classifiedCategory as string) || itemCategory,
        );
        itemCategory = (item._classifiedCategory as string) || itemCategory;

        if (item._aiContext) {
            schemaData['_aiContext'] = item._aiContext;
            finalTrustScore = computeBlendedTrustScore(apiTrustScore, item._aiContext);
            finalTrustTier = 'ai_enriched';
        }
    } else {
        schemaData = getSchemaData(item, schemaMapper);
    }

    const id = constructId({ ...item, ...dbItemProps }, _idProps);
    const { trustScore: _ts, ...cleanDbProps } = dbItemProps;

    return {
        id,
        category: itemCategory,
        trustScore: finalTrustScore,
        trustTier: finalTrustTier,
        schemaData,
        cleanDbProps,
        ...extractEntityFields(item, schemaData),
    };
}

// ─── computeBlendedTrustScore ────────────────────────────────────────────────

/**
 * Weighted blend: 40% source trust + 60% AI trust, with modifiers
 * based on AI confidence signals (relevance score, content quality).
 */
export function computeBlendedTrustScore(
    apiTrust: TrustScoreConfig,
    aiContext: { ai_relevance_score?: number; ai_content_quality?: string },
): number {
    const aiEnriched = apiTrust.aiEnriched ?? apiTrust.source;
    let score = parseFloat(((apiTrust.source * 0.4) + (aiEnriched * 0.6)).toFixed(1));

    const relevance = aiContext.ai_relevance_score;
    const quality = aiContext.ai_content_quality;

    if (typeof relevance === 'number') {
        score += (relevance - 0.5) * 3; // range: -1.5 to +1.5
    }
    if (quality === 'low') score -= 0.5;
    if (quality === 'high') score += 0.5;

    // Clamp to 0–10
    return parseFloat(Math.max(0, Math.min(10, score)).toFixed(1));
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
): Promise<SaveResponseResult | undefined> {
    if (!Array.isArray(data.results) || data.results.length === 0) return undefined;

    if (!mongoose.models['reevitems']) mongoose.model('reevitems', schema);
    const model = mongoose.model<any>('reevitems');

    // Build all documents up-front
    const docs = data.results.map(value => {
        const item = value as EnrichedResult;
        const built = buildReevItem(item, dbItemProps, _idProps, schemaMapper);
        return {
            id: built.id,
            ...built.cleanDbProps,
            category: built.category,
            trustScore: built.trustScore,
            trustTier: built.trustTier,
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
        };
    });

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

    return { current_page: data.currentPage, total_pages: data.totalPages };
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
