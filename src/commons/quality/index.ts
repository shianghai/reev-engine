/**
 * Multi-attribute quality model.
 *
 * Six attributes (Accuracy, Completeness, Timeliness, Consistency, Validity,
 * Reliability), each 0–100, combined into one weighted `overall`. Replaces the
 * old opaque `trustScore` blend, which only fired for AI-enriched sources and
 * was never used for ranking.
 *
 * Entry points:
 *   - {@link computeQuality} — the scorer (pure).
 *   - {@link computeRecordSignals} — record payload → per-record signals.
 *   - {@link resolveSourceProfile} — plugin manifest → source profile.
 *   - {@link ConsensusCollector} — cross-source agreement within a search run.
 */

export * from './types.js';
export * from './weights.js';
export * from './tier_defaults.js';
export * from './signals.js';
export * from './consensus.js';
export * from './compute_quality.js';
export * from './apply_consensus.js';

export { scoreAccuracy, humanVerificationScore } from './scorers/accuracy.js';
export { scoreCompleteness } from './scorers/completeness.js';
export { scoreTimeliness, ageHoursSince } from './scorers/timeliness.js';
export { scoreConsistency } from './scorers/consistency.js';
export { scoreValidity } from './scorers/validity.js';
export { scoreReliability } from './scorers/reliability.js';
