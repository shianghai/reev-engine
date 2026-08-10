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

const ReevItemSchema = new Schema({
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
    // Reserved for the enrichment / relationships pipeline (defaulted for now).
    /** Disambiguating name, e.g. "Apple iPhone 17 Pro Max". */
    canonicalName: {
        type: String,
        default: null,
    },
    /** Every observed name for this entity. */
    aliases: {
        type: [String],
        default: [],
    },
    /** Knowledge-graph edges to other entities. */
    relationships: {
        type: [Schema.Types.Mixed],
        default: [],
    },
}, { timestamps: true });

// ─── Indexes ─────────────────────────────────────────────────────────────────

ReevItemSchema.index({ searchPhrase: 1 });
ReevItemSchema.index({ category: 1, searchPhrase: 1 });
ReevItemSchema.index({ sourceName: 1, searchPhrase: 1 });
ReevItemSchema.index({ trustScore: -1 });
ReevItemSchema.index({ name: 1 });
ReevItemSchema.index({ category: 1, subcategory: 1 });
// Backs the quality-ordered keyset pagination in DBService.scrollItems.
ReevItemSchema.index({ 'quality.overall': -1, _id: -1 });
ReevItemSchema.index({ 'review.state': 1 });

export default ReevItemSchema;
