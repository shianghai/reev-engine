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
});

// ─── Indexes ─────────────────────────────────────────────────────────────────

ReevItemSchema.index({ searchPhrase: 1 });
ReevItemSchema.index({ category: 1, searchPhrase: 1 });
ReevItemSchema.index({ sourceName: 1, searchPhrase: 1 });
ReevItemSchema.index({ trustScore: -1 });

export default ReevItemSchema;
