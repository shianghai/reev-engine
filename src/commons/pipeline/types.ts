/**
 * Pluggable item-processing pipeline.
 *
 * A pipeline is an ordered list of {@link PipelineStage}s. Each stage receives
 * the whole batch of parsed items for one page and returns them (usually the
 * same array, mutated) after performing one action — extracting a name,
 * classifying a type, deriving relationships, etc. New behaviour is added by
 * writing a stage and registering it in `default_pipeline.ts`.
 *
 * Stages communicate their output by attaching underscore-prefixed transport
 * fields to each raw item (the same convention the AI enrichment already uses
 * with `_classifiedCategory`/`_extractedData`). Persistence lifts these onto
 * top-level document columns; see {@link PIPELINE_FIELDS}.
 */

import type { SchemaMapperEntry } from '../types/config.js';

/** Transport-field keys attached to items by stages and read at persist time. */
export const PIPELINE_FIELDS = {
    name: '_name',
    subcategory: '_subcategory',
    confidence: '_confidence',
    status: '_status',
    relationships: '_relationships',
    aliases: '_aliases',
    canonicalName: '_canonicalName',
    // ── Core entity fields (core-fields stage) ──
    // The source-agnostic projection of `itemInfo`: with these four, a UI can
    // render an item from any source without knowing its category or plugin.
    description: '_description',
    imageUrl: '_imageUrl',
    url: '_url',
    // ── Canonicalisation (canonical-name stage) ──
    /** `normaliseKey(canonicalName)` — the grouping key shared with consensus. */
    canonicalKey: '_canonicalKey',
    /** 0–1 trust in `_canonicalName`; drives the `needs_review` downgrade. */
    canonicalConfidence: '_canonicalConfidence',
} as const;

/** Read-only context shared with every stage for one endpoint's page of items. */
export interface PipelineContext {
    searchId: string;
    apiName: string;
    endpointName: string;
    query: string;
    /** Plugin behaviour: `ai_enriched` sources classify with AI; `standard` use config. */
    behaviorType: 'standard' | 'ai_enriched';
    /** Configured/classified base category (the coarse "type"). */
    category: string;
    /** Per-endpoint configured subcategory (non-ai sources). */
    subcategory?: string;
    schemaMapper: SchemaMapperEntry[];
    /** The `schemaMapper` entry that yields `name`, if the manifest declares one. */
    nameMapping?: string | string[];
    /** Whether AI extraction is available (an API key is configured). */
    aiEnabled: boolean;
    /**
     * Epoch-ms wall-clock deadline for the current run, set by the runner.
     * Stages that loop over items making network calls should check it (see
     * {@link budgetExhausted}) and stop early rather than overrun it — the
     * runner will abandon them at the deadline anyway, and stopping cleanly
     * leaves the items it already processed enriched.
     */
    deadline?: number;
}

/** A single pluggable step in the pipeline. */
export interface PipelineStage {
    /** Stable identifier used in logs. */
    readonly name: string;
    /**
     * Transform the batch. Should return the (usually same) items array. May be
     * a no-op. Must not throw for expected failures — the runner guards stages,
     * but a stage should degrade gracefully (leave items unchanged).
     */
    process(items: Record<string, unknown>[], ctx: PipelineContext): Promise<Record<string, unknown>[]>;
}
