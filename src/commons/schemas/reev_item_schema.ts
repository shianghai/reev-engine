import mongoose from 'mongoose';

const { Schema } = mongoose;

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
    trustScore: {
        type: Number,
        min: 0,
        max: 10,
        default: 5.0,
    },
    trustTier: {
        type: String,
        default: 'unknown',
    },
    itemInfo: {
        type: Schema.Types.Mixed,
    },

    // ── Entity / knowledge-graph fields ──
    // Identity stays in `id`; these are display + classification + (reserved) graph.
    /** Searchable display name (populated by the name-extraction pipeline stage). */
    name: String,
    /** Finer classification within `category` (populated by the type stage). */
    subcategory: String,
    /** Classification confidence (0–1); deterministic sources are 1. */
    confidence: {
        type: Number,
        min: 0,
        max: 1,
        default: 1,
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
});

// ─── Indexes ─────────────────────────────────────────────────────────────────

ReevItemSchema.index({ searchPhrase: 1 });
ReevItemSchema.index({ category: 1, searchPhrase: 1 });
ReevItemSchema.index({ sourceName: 1, searchPhrase: 1 });
ReevItemSchema.index({ trustScore: -1 });
ReevItemSchema.index({ name: 1 });
ReevItemSchema.index({ category: 1, subcategory: 1 });

export default ReevItemSchema;
