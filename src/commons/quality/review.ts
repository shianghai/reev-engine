/**
 * Human review and its effect on quality.
 *
 * In this system "manually reviewed" means the admin portal's preview flow: an
 * operator runs a search with `save: false`, inspects the live results, and
 * saves the ones they accept. **The save is the approval.** There is no
 * separate approve/reject step to perform.
 *
 * That path used to produce the WORST scores in the system — it bypassed the
 * scorer entirely and fabricated `trustScore` from the plugin manifest, so the
 * one class of data a human had actually vetted carried a made-up number. This
 * module closes that gap: saving a reviewed record re-scores it with the
 * verification factor populated, so approval visibly raises its accuracy.
 */

import type { QualityScores, ReviewInfo, ReviewerRole } from './types.js';
import { computeQuality, factorsFromExplain, toLegacyTrustScore } from './compute_quality.js';

/** Who performed the review, as supplied by the admin layer. */
export interface Reviewer {
    /** Identifier of the reviewing user, if known. */
    by?: string | undefined;
    /** Seniority — a senior/admin approval carries a larger boost. */
    role?: ReviewerRole | undefined;
    /** Reviewer's self-reported confidence, 0–1. Scales the boost down. */
    confidence?: number | undefined;
    notes?: string | undefined;
}

const VALID_ROLES: ReviewerRole[] = ['operator', 'senior', 'admin'];

/** Builds an approval record, defaulting to an anonymous operator-level review. */
export function approvalFor(reviewer: Reviewer = {}, now = new Date()): ReviewInfo {
    const role = reviewer.role && VALID_ROLES.includes(reviewer.role) ? reviewer.role : 'operator';

    return {
        state: 'approved',
        reviewerRole: role,
        reviewedAt: now,
        ...(reviewer.by ? { reviewedBy: reviewer.by } : {}),
        ...(typeof reviewer.confidence === 'number' ? { reviewerConfidence: reviewer.confidence } : {}),
        ...(reviewer.notes ? { notes: reviewer.notes } : {}),
    };
}

export interface RescoredReview {
    review: ReviewInfo;
    quality: QualityScores | undefined;
    /** Legacy 0–10 column, kept in step with the new score. */
    trustScore: number | undefined;
}

/**
 * Applies a review to a record and re-scores it from its own stored factors.
 *
 * Returns `quality: undefined` when the record carries no factors blob to
 * reconstruct from (a hand-built item, or one saved before the quality model).
 * Callers should then leave the existing score alone rather than inventing one.
 */
export function rescoreReviewed(
    quality: { factors?: Record<string, unknown> } | undefined,
    reviewer: Reviewer = {},
    opts: { profile?: string | undefined; now?: Date } = {},
): RescoredReview {
    const now = opts.now ?? new Date();
    const review = approvalFor(reviewer, now);

    const explain = quality?.factors;
    if (!explain || typeof explain !== 'object') {
        return { review, quality: undefined, trustScore: undefined };
    }

    const rescored = computeQuality(
        factorsFromExplain(explain, { review }),
        { profile: opts.profile, now },
    );

    return { review, quality: rescored, trustScore: toLegacyTrustScore(rescored.overall) };
}
