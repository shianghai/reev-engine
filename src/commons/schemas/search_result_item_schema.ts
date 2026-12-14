/**
 * `searchresultitems` — a verbatim archive of what each source returned.
 *
 * `parseResponse` maps upstream JSON through the endpoint's `schemaMapper` and
 * drops the original. A better extractor shipped tomorrow therefore cannot be
 * re-run over yesterday's results: the only way to improve historical data is to
 * re-query every source and pay the API cost again. This collection is the
 * escape hatch — the raw item exactly as it arrived, plus enough provenance to
 * know which search produced it and what became of it.
 *
 * Append-mostly, no hot reads. The reprocessor scans `processedAt: null`.
 */
import mongoose from 'mongoose';
import { config } from '../config.js';

const { Schema } = mongoose;

const SearchResultItemSchema = new Schema({
    // ── what search produced it ──
    searchId: { type: String, index: true },
    searchPhrase: { type: String, index: true },

    // ── where it came from ──
    /** Plugin name, e.g. 'google'. */
    sourceName: String,
    sourceDisplayName: String,
    sourceUrl: String,
    /** Endpoint name, e.g. 'searchGoogle'. */
    sourceEndpoint: String,
    /** Upstream page number this item came from. */
    page: Number,
    /** Index within that page — preserves the source's own ranking. */
    position: Number,
    /** Resolved request URL, secrets redacted. */
    requestUrl: String,

    // ── the payload ──
    /** The upstream item, unmodified. */
    raw: Schema.Types.Mixed,
    /**
     * sha256 over the canonical (sorted-key) JSON of
     * `{ sourceName, sourceEndpoint, raw }`. Unique, so replaying a page — which
     * the PhraseCache resume logic makes likely — is idempotent rather than
     * duplicating.
     */
    rawHash: { type: String, unique: true },

    // ── what became of it ──
    identityKeys: { type: [String], default: [] },
    /** The `entities.id` this raw item resolved to. */
    entityId: { type: String, default: null },
    resolution: {
        type: String,
        enum: ['new', 'matched', 'skipped', 'pending'],
        default: 'pending',
    },

    // ── reprocessing ──
    processedAt: { type: Date, default: null },
    reprocessCount: { type: Number, default: 0 },
    fetchedAt: { type: Date, default: Date.now },
}, { timestamps: true });

// ─── Indexes ─────────────────────────────────────────────────────────────────

/** Backs the reprocessor's queue scan for un-reprocessed records, oldest first. */
SearchResultItemSchema.index({ processedAt: 1, fetchedAt: 1 });
SearchResultItemSchema.index({ entityId: 1 });
SearchResultItemSchema.index({ sourceName: 1, searchPhrase: 1 });

// Optional retention. Raw pages are small and keeping them is the point, so the
// default (0) is "keep forever" and no TTL index is created at all — adding one
// later is a migration, but turning an existing one off is not, so it must not
// be created speculatively.
if (config.RAW_RESULTS_TTL_DAYS > 0) {
    SearchResultItemSchema.index(
        { fetchedAt: 1 },
        { expireAfterSeconds: config.RAW_RESULTS_TTL_DAYS * 86_400 },
    );
}

export default SearchResultItemSchema;
