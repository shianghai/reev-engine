/**
 * Backfills the multi-attribute quality score onto documents written before
 * the quality model existed (or by an older scorer version).
 *
 * Those documents carry only a 0–10 `trustScore` derived from the old blend,
 * plus their `itemInfo` payload — which is enough to recompute completeness,
 * validity and internal consistency exactly. What cannot be recovered is
 * cross-source consensus (that needs a live search) and, for documents written
 * before `timestamps: true`, the fetch time — the `_id` generation time stands
 * in, since an ObjectId embeds its creation timestamp.
 *
 * Idempotent: documents already at the current scorer version are skipped, so a
 * second run is a no-op. Pass `--force` to re-score everything anyway (after a
 * weight change), and `--dry-run` to report without writing.
 *
 * Usage:
 *   npx tsx scripts/backfill_quality.ts [--dry-run] [--force] [--batch=500]
 */

import 'dotenv/config';
import mongoose from 'mongoose';
import { config } from '../src/commons/config.js';
import ReevItemSchema from '../src/commons/schemas/reev_item_schema.js';
import { computeQuality, toLegacyTrustScore } from '../src/commons/quality/compute_quality.js';
import { resolveSourceProfile } from '../src/commons/quality/tier_defaults.js';
import { computeRecordSignals } from '../src/commons/quality/signals.js';
import { ageHoursSince } from '../src/commons/quality/scorers/timeliness.js';
import { QUALITY_VERSION, type ReviewInfo } from '../src/commons/quality/types.js';

interface LegacyDoc {
    _id: mongoose.Types.ObjectId;
    id: string;
    category?: string;
    trustScore?: number;
    trustTier?: string;
    enriched?: boolean;
    confidence?: number;
    itemInfo?: Record<string, unknown>;
    fetchedAt?: Date;
    createdAt?: Date;
    review?: ReviewInfo;
    quality?: { version?: string };
}

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const force = args.includes('--force');
const batchSize = Number(args.find((a) => a.startsWith('--batch='))?.split('=')[1] ?? 500);

/**
 * Best available "when was this collected" for a legacy document:
 * explicit `fetchedAt` → `createdAt` → the ObjectId's embedded timestamp.
 */
function fetchedAtOf(doc: LegacyDoc): Date {
    return doc.fetchedAt ?? doc.createdAt ?? doc._id.getTimestamp();
}

/**
 * Reconstructs the source profile from what the document retained. Only
 * `trustTier` and the legacy 0–10 `trustScore` survived, so the tier defaults
 * fill in authority, independence and the refresh window.
 */
function sourceProfileOf(doc: LegacyDoc) {
    return resolveSourceProfile({
        // The legacy trustScore was itself a blended output, not the raw source
        // trust — but it is the only source-level signal the document kept, and
        // it is closer than falling back to the tier default alone.
        source: typeof doc.trustScore === 'number' ? doc.trustScore : undefined,
        tier: doc.trustTier ?? 'unknown',
    });
}

async function main(): Promise<void> {
    await mongoose.connect(config.MONGODB_URI, { maxPoolSize: 5 });
    const model = mongoose.models['reevitems']
        ? mongoose.model('reevitems')
        : mongoose.model('reevitems', ReevItemSchema);

    // Loosely typed on purpose: this script reads pre-migration documents whose
    // shape predates the current schema, so the model's inferred doc type would
    // fight every field access.
    const collection = model.collection;

    const filter = force ? {} : { 'quality.version': { $ne: QUALITY_VERSION } };
    const total = await collection.countDocuments(filter);
    console.log(`Found ${total} document(s) to backfill (version !== ${QUALITY_VERSION}${force ? ', forced' : ''}).`);

    if (total === 0) {
        await mongoose.disconnect();
        return;
    }

    let processed = 0;
    let updated = 0;
    let ops: Parameters<typeof collection.bulkWrite>[0] = [];

    const flush = async (): Promise<void> => {
        if (ops.length === 0) return;
        if (!dryRun) {
            const res = await collection.bulkWrite(ops, { ordered: false });
            updated += res.modifiedCount ?? 0;
        } else {
            updated += ops.length;
        }
        ops = [];
    };

    const cursor = collection.find(filter);

    for await (const raw of cursor) {
        const doc = raw as unknown as LegacyDoc;
        processed++;

        const category = doc.category ?? 'unknown';
        const itemInfo = doc.itemInfo ?? {};
        const fetchedAt = fetchedAtOf(doc);

        const signals = computeRecordSignals(itemInfo, category, fetchedAt.getTime());
        const quality = computeQuality({
            source: sourceProfileOf(doc),
            review: doc.review ?? { state: 'unreviewed' },
            // A legacy `confidence` of exactly 1 is the old hard-coded default
            // for deterministic sources, not a real measurement — drop it rather
            // than let a synthetic perfect score into the accuracy blend.
            extractionConfidence: doc.confidence === 1 ? null : doc.confidence ?? null,
            // Consensus needs a live multi-source search; it stays unresolved
            // until this record is seen by one.
            consensus: null,
            completeness: signals.completeness,
            validity: signals.validity,
            internalConsistency: signals.internalConsistency,
            ageHours: ageHoursSince(fetchedAt),
        }, { profile: config.QUALITY_PROFILE });

        ops.push({
            updateOne: {
                filter: { _id: doc._id },
                update: {
                    $set: {
                        quality,
                        trustScore: toLegacyTrustScore(quality.overall),
                        fetchedAt,
                        ...(doc.review ? {} : { review: { state: 'unreviewed' } }),
                    },
                },
            },
        });

        if (ops.length >= batchSize) {
            await flush();
            console.log(`  … ${processed}/${total}`);
        }
    }

    await flush();

    console.log(
        dryRun
            ? `Dry run: ${updated} document(s) would be updated (nothing written).`
            : `Backfill complete: ${updated} document(s) updated.`,
    );

    await mongoose.disconnect();
}

main().catch(async (err) => {
    console.error('Backfill failed:', err);
    await mongoose.disconnect().catch(() => { /* already down */ });
    process.exit(1);
});
