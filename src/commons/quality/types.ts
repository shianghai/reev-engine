/**
 * Types for the multi-attribute quality model.
 *
 * The model replaces the old single opaque `trustScore` blend with six
 * independently-computed attributes (Accuracy, Completeness, Timeliness,
 * Consistency, Validity, Reliability), each on a 0–100 scale, plus a weighted
 * `overall`. Scoring is a pure function of {@link QualityFactors} — no Mongo,
 * no network — so every ingest path (persisted worker, live search, admin
 * preview, admin save) can share one scorer.
 *
 * Attributes from the wider quality framework that are not computed yet
 * (traceability, integrity, relevance, uniqueness, understandability,
 * accessibility) are reserved in {@link QualityScores.reserved} with a
 * documented hook, rather than being faked with constants.
 */

import type { TrustTier } from '../types/config.js';

/** Current scorer version. Bump when the formula changes so a backfill can target old docs. */
export const QUALITY_VERSION = 'q1';

// ─── Source profile ──────────────────────────────────────────────────────────

/**
 * Per-source quality characteristics. Declared (optionally) in a plugin
 * manifest's `trustScore` block; anything omitted is filled from the tier
 * defaults, so no manifest has to change.
 */
export interface SourceProfile {
    /** Baseline credibility of the source, 0–100. */
    sourceTrust: number;
    /** Historical correctness / uptime of the source, 0–100. */
    reliability: number;
    /** Weight of this source's vote when sources disagree, 0–100. */
    authority: number;
    /** Whether this counts as an independent organisation (guards correlated errors). */
    independent: boolean;
    /** How often data from this source is expected to change; drives Timeliness decay. */
    refreshIntervalHours: number;
    /** The declared provenance tier, preserved verbatim. */
    tier: TrustTier | string;
}

// ─── Human review ────────────────────────────────────────────────────────────

export type ReviewState = 'unreviewed' | 'approved' | 'rejected' | 'edited';

/** Reviewer seniority. A more senior approval carries a larger accuracy boost. */
export type ReviewerRole = 'operator' | 'senior' | 'admin';

export interface ReviewInfo {
    state: ReviewState;
    reviewedBy?: string;
    reviewerRole?: ReviewerRole;
    /** Reviewer's self-reported confidence, 0–1. Scales the verification boost. */
    reviewerConfidence?: number;
    reviewedAt?: Date | string;
    notes?: string;
}

// ─── Per-attribute input signals ─────────────────────────────────────────────

/**
 * Cross-source agreement for one record, produced by the consensus pass once
 * every source in a search run has reported.
 */
export interface ConsensusSignal {
    /** Authority-weighted agreement 0–100, or `null` when only one source saw the entity. */
    agreement: number | null;
    /** How many sources produced a record for the same normalised entity. */
    sourceCount: number;
    /** How many of those are independent organisations. */
    independentSourceCount: number;
}

export interface CompletenessSignal {
    requiredPresent: number;
    requiredTotal: number;
    optionalPresent: number;
    optionalTotal: number;
}

export interface ValiditySignal {
    rulesPassed: number;
    rulesTotal: number;
    /** Names of rules that failed hard (e.g. a future date of birth). Any entry forces validity = 0. */
    hardFailures: string[];
}

export interface InternalConsistencySignal {
    rulesPassed: number;
    rulesTotal: number;
}

/** Everything the scorer needs about one record. */
export interface QualityFactors {
    source: SourceProfile;
    review?: ReviewInfo | undefined;
    /**
     * Confidence of the AI extraction/classification step, 0–1.
     * `null`/`undefined` for deterministic sources that ran no extraction — the
     * factor is then renormalised away rather than counted as a perfect 1.
     */
    extractionConfidence?: number | null | undefined;
    consensus?: ConsensusSignal | null | undefined;
    completeness: CompletenessSignal;
    validity: ValiditySignal;
    internalConsistency: InternalConsistencySignal;
    /** Age of the data in hours. `null` when unknown (pre-timestamp records). */
    ageHours?: number | null | undefined;
    /** Observed historical accuracy of the source, 0–100. Defaults to `source.reliability`. */
    historicalAccuracy?: number | null | undefined;
}

// ─── Output ──────────────────────────────────────────────────────────────────

/** The six computed attributes, all 0–100. */
export interface QualityAttributes {
    accuracy: number;
    completeness: number;
    timeliness: number;
    consistency: number;
    validity: number;
    reliability: number;
}

export interface QualityScores extends QualityAttributes {
    /** Weighted combination of the six attributes, 0–100. */
    overall: number;
    /** The raw inputs behind the scores, so a UI can explain them without recomputing. */
    factors: Record<string, unknown>;
    version: string;
    computedAt: Date;
}
