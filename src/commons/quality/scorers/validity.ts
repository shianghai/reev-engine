/**
 * Validity — does the record conform to its schema and business rules?
 *
 *   validity = rulesPassed / rulesTotal × 100
 *
 * Except: any **hard failure** (a date of birth in the future, a negative
 * price) forces validity to 0 outright. A record carrying an impossible value
 * is not "mostly valid" — the impossible value is disqualifying.
 */

import type { ValiditySignal } from '../types.js';
import { NEUTRAL_SCORE, clamp, ratio } from '../weights.js';

export function scoreValidity(signal: ValiditySignal): number {
    if (signal.hardFailures.length > 0) return 0;

    const passRatio = ratio(signal.rulesPassed, signal.rulesTotal);
    // No rules to check (unregistered category) is neutral, not perfect.
    if (passRatio === null) return NEUTRAL_SCORE;

    return clamp(passRatio);
}
