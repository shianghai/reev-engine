/**
 * Tier → source-profile defaults.
 *
 * A plugin manifest only has to declare `trustScore.tier` (and optionally
 * `source`); every other profile field is filled in from this table. That keeps
 * existing manifests working unchanged while giving the scorer the inputs it
 * needs.
 *
 * Calibrated against the reliability guidance in the quality framework:
 * government/official registries ~97–99, bank/paid APIs ~95–98, structured free
 * APIs ~80s, user input ~70, OCR/scraping ~65.
 */

import type { TrustTier } from '../types/config.js';
import type { SourceProfile } from './types.js';
import { clamp } from './weights.js';

type TierDefaults = Omit<SourceProfile, 'tier'>;

const TIER_DEFAULTS: Record<string, TierDefaults> = Object.freeze({
    paid_official: { sourceTrust: 95, reliability: 97, authority: 100, independent: true, refreshIntervalHours: 24 },
    paid_structured: { sourceTrust: 88, reliability: 93, authority: 85, independent: true, refreshIntervalHours: 24 },
    paid_community: { sourceTrust: 85, reliability: 90, authority: 75, independent: true, refreshIntervalHours: 48 },
    free_structured: { sourceTrust: 70, reliability: 82, authority: 55, independent: true, refreshIntervalHours: 24 },
    ai_enriched: { sourceTrust: 72, reliability: 80, authority: 50, independent: false, refreshIntervalHours: 12 },
    free_unverified: { sourceTrust: 55, reliability: 65, authority: 35, independent: true, refreshIntervalHours: 24 },
    scraped: { sourceTrust: 50, reliability: 60, authority: 30, independent: false, refreshIntervalHours: 12 },
    unverified: { sourceTrust: 40, reliability: 50, authority: 20, independent: false, refreshIntervalHours: 24 },
    unknown: { sourceTrust: 40, reliability: 50, authority: 20, independent: false, refreshIntervalHours: 24 },
});

const FALLBACK: TierDefaults = TIER_DEFAULTS['unknown']!;

/** The declared profile shape on a plugin manifest (all fields optional bar `tier`). */
export interface TrustScoreLike {
    /** Manifest-declared base trust on the legacy 0–10 scale. */
    source?: number;
    /** Legacy 0–10 override for AI-enriched sources. */
    aiEnriched?: number;
    tier?: TrustTier | string;
    /** 0–100 overrides. */
    reliability?: number;
    authority?: number;
    independent?: boolean;
    refreshIntervalHours?: number;
}

/**
 * Builds a complete {@link SourceProfile} from whatever the manifest declared.
 *
 * `source`/`aiEnriched` stay on their legacy 0–10 scale in the manifest and are
 * multiplied up here, so no plugin.yaml has to be rewritten. `enriched` selects
 * the `aiEnriched` value when the record went through AI extraction.
 */
export function resolveSourceProfile(
    declared: TrustScoreLike | undefined,
    opts: { enriched?: boolean } = {},
): SourceProfile {
    const tier = declared?.tier ?? 'unknown';
    const defaults = TIER_DEFAULTS[tier] ?? FALLBACK;

    const legacy = opts.enriched && typeof declared?.aiEnriched === 'number'
        ? declared.aiEnriched
        : declared?.source;

    return {
        sourceTrust: typeof legacy === 'number' ? clamp(legacy * 10) : defaults.sourceTrust,
        reliability: typeof declared?.reliability === 'number' ? clamp(declared.reliability) : defaults.reliability,
        authority: typeof declared?.authority === 'number' ? clamp(declared.authority) : defaults.authority,
        independent: typeof declared?.independent === 'boolean' ? declared.independent : defaults.independent,
        refreshIntervalHours: typeof declared?.refreshIntervalHours === 'number' && declared.refreshIntervalHours > 0
            ? declared.refreshIntervalHours
            : defaults.refreshIntervalHours,
        tier,
    };
}

/** Whether a string is a tier this table knows about. Used by the manifest validator. */
export function isKnownTier(tier: string): boolean {
    return tier in TIER_DEFAULTS;
}

/** All recognised tier names, for validation error messages. */
export function knownTiers(): string[] {
    return Object.keys(TIER_DEFAULTS);
}

export default TIER_DEFAULTS;
