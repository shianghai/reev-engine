/**
 * The `entities` collection.
 *
 * Formerly `reevitems`, which stored one document per *sighting*: search
 * "iphone 17 pro" twice and a retitled Google page hashed to a different `id`
 * and landed as a second document. The rename comes with the fields that make
 * de-duplication possible — `identityKeys`, `canonicalKey` — so the collection
 * accumulates entities rather than duplicates.
 *
 * The quality model, the review block, `itemInfo` and the consensus pass are
 * unchanged.
 */
import mongoose from 'mongoose';

const { Schema } = mongoose;

/**
 * Per-attribute quality breakdown (0–100 each).
 *
 * `overall` is the weighted combination and is what results are ranked by.
 * `factors` carries the raw inputs so a UI can explain a score without
 * recomputing it. See `commons/quality/` for the model.
 */
const QualitySchema = new Schema({
    accuracy: { type: Number, min: 0, max: 100 },
    completeness: { type: Number, min: 0, max: 100 },
    timeliness: { type: Number, min: 0, max: 100 },
    consistency: { type: Number, min: 0, max: 100 },
    validity: { type: Number, min: 0, max: 100 },
    reliability: { type: Number, min: 0, max: 100 },
    overall: { type: Number, min: 0, max: 100 },
    /** Raw scoring inputs, for explainability. */
    factors: { type: Schema.Types.Mixed },
    /** Scorer version, so a backfill can target documents scored by an older formula. */
    version: { type: String, default: 'q1' },
    computedAt: { type: Date },
}, { _id: false });

/**
 * Human review state. Populated by the admin portal's preview → Save flow:
 * an operator inspects live results and saving them IS the approval.
 */
const ReviewSchema = new Schema({
    state: {
        type: String,
        enum: ['unreviewed', 'approved', 'rejected', 'edited'],
        default: 'unreviewed',
    },
    reviewedBy: String,
    reviewerRole: {
        type: String,
        enum: ['operator', 'senior', 'admin'],
    },
    /** Reviewer's self-reported confidence (0–1); scales the accuracy boost. */
    reviewerConfidence: { type: Number, min: 0, max: 1 },
    reviewedAt: Date,
    notes: String,
}, { _id: false });

const EntitySchema = new Schema({
    id: {
        type: String,
        unique: true,
    },
    category: String,
    sourceName: String,
    sourceUrl: String,
    sourceEndpoint: String,
    searchPhrase: String,
    /**
     * Legacy 0–10 score, now DERIVED from `quality.overall` (overall / 10).
     * Kept so existing indexes, admin filters and clients keep working.
     * New code should read `quality.overall`.
     */
    trustScore: {
        type: Number,
        min: 0,
        max: 10,
        default: 5.0,
    },
    /** Provenance tier of the source, preserved verbatim (never overwritten by enrichment). */
    trustTier: {
        type: String,
        default: 'unknown',
    },
    /** Whether AI extraction produced this record's fields. */
    enriched: {
        type: Boolean,
        default: false,
    },
    /** Multi-attribute quality breakdown. */
    quality: { type: QualitySchema, default: undefined },
    /** Human review state. */
    review: { type: ReviewSchema, default: () => ({ state: 'unreviewed' }) },
    /** When this record's data was retrieved from the source — drives Timeliness. */
    fetchedAt: { type: Date, default: Date.now },
    itemInfo: {
        type: Schema.Types.Mixed,
    },
    /**
     * Normalised `searchPhrase`, matched with exact equality.
     *
     * The read path used an unanchored case-insensitive `$regex`, which cannot
     * take prefix bounds from an index. Equality on a normalised key is what
     * that query actually meant, and it lets one compound index serve the
     * filter, the sort and the pagination.
     */
    searchPhraseKey: String,

    // ── Core entity fields ──
    // The source-agnostic projection of `itemInfo`: with `name` these four let a
    // UI render an item from any source without knowing its category or which
    // plugin produced it. They remain in `itemInfo` too — the category
    // sub-schemas validate against those keys and `quality/consensus`
    // `comparableFields` reads `title`/`name`/`url` out of it.
    /** One-line summary of the entity. */
    description: String,
    /** Primary image. */
    imageUrl: String,
    /** Canonical page for the entity on its source. */
    url: String,

    // ── Entity / knowledge-graph fields ──
    // Identity stays in `id`; these are display + classification + (reserved) graph.
    /** Searchable display name (populated by the name-extraction pipeline stage). */
    name: String,
    /** Finer classification within `category` (populated by the type stage). */
    subcategory: String,
    /**
     * Classification confidence (0–1) from the AI type-extraction stage.
     * Absent for deterministic sources, which run no extraction step — absence
     * means "not applicable", not "zero confidence".
     */
    confidence: {
        type: Number,
        min: 0,
        max: 1,
    },
    /** Review state derived from confidence. */
    status: {
        type: String,
        enum: ['ok', 'needs_review', 'unknown'],
        default: 'ok',
    },
    /**
     * Disambiguating name, e.g. "Apple iPhone 17 Pro Max". Populated by the
     * canonical-name pipeline stage; `null` only when nothing could resolve it.
     */
    canonicalName: {
        type: String,
        default: null,
    },
    /** `normaliseKey(canonicalName)` — the grouping key identity matching uses. */
    canonicalKey: String,
    /** 0–1 trust in `canonicalName`. Decides whether a later sighting may promote its own. */
    canonicalNameConfidence: {
        type: Number,
        min: 0,
        max: 1,
    },
    /** Every observed name for this entity. Grows on every re-sighting. */
    aliases: {
        type: [String],
        default: [],
    },
    /**
     * Resolved identity keys (see `commons/entity/identity.ts`). Any shared
     * strong key means "the same entity". Internal — projected out of client
     * responses.
     */
    identityKeys: {
        type: [String],
        default: [],
    },
    /** Bumped whenever a re-sighting matches this entity. `fetchedAt` is not touched. */
    lastSeenAt: Date,
    /** Last time the refresher looked at this entity, whether or not it changed. */
    lastCheckedAt: Date,
    /** The refresher will not pick this entity up again before this time (failure backoff). */
    nextRefreshAt: Date,
    /** Consecutive failed refreshes; reset on success. Drives the backoff. */
    refreshFailures: {
        type: Number,
        default: 0,
    },
    /** Knowledge-graph edges to other entities. */
    relationships: {
        type: [Schema.Types.Mixed],
        default: [],
    },
}, { timestamps: true });

// ─── Indexes ─────────────────────────────────────────────────────────────────

EntitySchema.index({ searchPhrase: 1 });
EntitySchema.index({ category: 1, searchPhrase: 1 });
EntitySchema.index({ sourceName: 1, searchPhrase: 1 });
EntitySchema.index({ trustScore: -1 });
EntitySchema.index({ name: 1 });
EntitySchema.index({ category: 1, subcategory: 1 });
// Backs the quality-ordered keyset pagination in DBService.scrollItems.
EntitySchema.index({ 'quality.overall': -1, _id: -1 });
EntitySchema.index({ 'review.state': 1 });
// Serves the refresher's staleness scan: per source, oldest `fetchedAt` first.
EntitySchema.index({ sourceName: 1, fetchedAt: 1 });

// Multikey, and deliberately NOT unique: a unique multikey index rejects any
// document sharing a single element with an existing one, which is stricter
// than the match rule in `entity/identity.ts` and fails outright on the empty
// arrays that sources with no resolvable key produce.
EntitySchema.index({ identityKeys: 1 });
EntitySchema.index({ canonicalKey: 1 });
EntitySchema.index({ category: 1, canonicalKey: 1 });
// Serves the search read's filter + sort + pagination from one index with no
// in-memory sort, replacing the unanchored $regex scan.
EntitySchema.index({ searchPhraseKey: 1, 'quality.overall': -1, _id: -1 });

export default EntitySchema;
