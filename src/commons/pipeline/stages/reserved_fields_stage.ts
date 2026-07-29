import type { PipelineStage } from '../types.js';
import { PIPELINE_FIELDS } from '../types.js';

/**
 * Reserved-fields stage: guarantees the knowledge-graph fields exist with safe
 * defaults (`relationships: []`, `aliases: []`, `canonicalName: null`).
 *
 * This is the documented insertion point for the future enrichment /
 * relationships pipeline — replace this no-op (or add stages before it in
 * `default_pipeline.ts`) to populate aliases, the canonical name, and graph
 * edges as sources are merged over time.
 */
export const reservedFieldsStage: PipelineStage = {
    name: 'reserved-fields',

    async process(items) {
        for (const item of items) {
            if (item[PIPELINE_FIELDS.relationships] === undefined) item[PIPELINE_FIELDS.relationships] = [];
            if (item[PIPELINE_FIELDS.aliases] === undefined) item[PIPELINE_FIELDS.aliases] = [];
            if (item[PIPELINE_FIELDS.canonicalName] === undefined) item[PIPELINE_FIELDS.canonicalName] = null;
        }
        return items;
    },
};
