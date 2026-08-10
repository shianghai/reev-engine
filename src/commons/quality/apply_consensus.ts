/**
 * The consensus second pass.
 *
 * Workers score records with `consensus: null`, because a worker only ever sees
 * one endpoint's results. Once every source in a search run has reported, the
 * engine resolves cross-source agreement and re-scores the affected records
 * here — reconstructing the scoring inputs from each document's own
 * `quality.factors`, so nothing has to be re-fetched, re-extracted or
 * re-validated.
 *
 * Only records whose entity more than one source saw are touched; everything
 * else keeps the score it was written with.
 */

import type mongoose from 'mongoose';
import type { ConsensusSignal, QualityScores } from './types.js';
import { computeQuality, factorsFromExplain, toLegacyTrustScore } from './compute_quality.js';
import { consensusEntriesFromDocs, resolveConsensus } from './consensus.js';
import { config } from '../config.js';
import logger from '../utils/logger.js';

/** The subset of a record this pass reads and writes. */
export interface ConsensusTarget {
    id: string;
    quality?: { factors?: Record<string, unknown> } & Partial<QualityScores>;
    trustScore?: number;
}

/** Re-scores one record against a resolved consensus signal. */
export function rescoreWithConsensus(
    quality: { factors?: Record<string, unknown> } | undefined,
    consensus: ConsensusSignal,
    profile?: string,
): QualityScores | null {
    const explain = quality?.factors;
    if (!explain || typeof explain !== 'object') return null;

    const factors = factorsFromExplain(explain, { consensus });
    return computeQuality(factors, { profile: profile ?? undefined });
}

/**
 * Applies resolved consensus to in-memory documents (the live/direct path,
 * where nothing is written). Mutates and returns the same array.
 */
export function applyConsensusToDocs<T extends ConsensusTarget>(
    docs: T[],
    signals: Map<string, ConsensusSignal>,
    profile?: string,
): T[] {
    for (const doc of docs) {
        const signal = signals.get(doc.id);
        // A null agreement means only one source saw it — nothing to revise.
        if (!signal || signal.agreement === null) continue;

        const rescored = rescoreWithConsensus(doc.quality, signal, profile);
        if (!rescored) continue;

        doc.quality = rescored;
        doc.trustScore = toLegacyTrustScore(rescored.overall);
    }
    return docs;
}

/**
 * One-shot consensus for an aggregated live result set: derives the
 * fingerprints from the documents themselves, resolves agreement, and revises
 * the scores in place.
 *
 * For callers that receive results over the event bus (the direct-search API,
 * which runs in a different process from the engine) and so never see the
 * worker's fingerprints. Mutates and returns the same array.
 */
export function applyLiveConsensus<T extends Record<string, unknown>>(docs: T[]): T[] {
    if (docs.length < 2) return docs;

    const signals = resolveConsensus(consensusEntriesFromDocs(docs));
    if (signals.size === 0) return docs;

    applyConsensusToDocs(docs as unknown as ConsensusTarget[], signals, config.QUALITY_PROFILE);
    return docs;
}

/**
 * Applies resolved consensus to persisted documents in one `bulkWrite`.
 *
 * Reads back only the corroborated ids (`quality.factors` + `id`) rather than
 * the whole search's output, so the pass costs one targeted find plus one bulk
 * update regardless of how many results the search produced.
 *
 * Returns the number of documents updated. Failures are logged, never thrown:
 * a missed consensus refinement must not fail a search whose results are
 * already safely persisted.
 */
export async function applyConsensusToDb(
    model: mongoose.Model<any>,
    signals: Map<string, ConsensusSignal>,
    profile?: string,
): Promise<number> {
    const corroborated = [...signals.entries()].filter(([, s]) => s.agreement !== null);
    if (corroborated.length === 0) return 0;

    try {
        const ids = corroborated.map(([id]) => id);
        const docs = await model
            .find({ id: { $in: ids } }, { id: 1, 'quality.factors': 1 })
            .lean()
            .exec() as Array<{ id: string; quality?: { factors?: Record<string, unknown> } }>;

        const ops = [];
        for (const doc of docs) {
            const signal = signals.get(doc.id);
            if (!signal) continue;

            const rescored = rescoreWithConsensus(doc.quality, signal, profile);
            if (!rescored) continue;

            ops.push({
                updateOne: {
                    filter: { id: doc.id },
                    update: {
                        $set: {
                            quality: rescored,
                            trustScore: toLegacyTrustScore(rescored.overall),
                        },
                    },
                },
            });
        }

        if (ops.length === 0) return 0;

        const res = await model.bulkWrite(ops, { ordered: false });
        return res.modifiedCount ?? 0;
    } catch (err) {
        logger.error({ err }, 'Consensus pass failed; records keep their single-source scores');
        return 0;
    }
}
