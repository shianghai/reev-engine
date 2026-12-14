import { Pipeline } from './pipeline.js';
import { nameExtractionStage } from './stages/name_extraction_stage.js';
import { coreFieldsStage } from './stages/core_fields_stage.js';
import { canonicalNameStage } from './stages/canonical_name_stage.js';
import { typeExtractionStage } from './stages/type_extraction_stage.js';
import { reservedFieldsStage } from './stages/reserved_fields_stage.js';

/**
 * The engine's default item-processing pipeline.
 *
 * THIS IS THE PLUG-IN POINT: add or reorder stages here. Order matters:
 *
 *   extract-name   resolves the display name (owns its own AI fallback)
 *   core-fields    fills description/imageUrl/url from that name's siblings
 *   canonical-name normalises the name into an identity, and on ai_enriched
 *                  sources returns the subcategory in the SAME batched call
 *   extract-type   classifies whatever canonical-name did not
 *   reserved-fields defaults the remaining knowledge-graph fields
 *
 * `canonical-name` before `extract-type` is deliberate: classification works far
 * better from a clean entity name than from a marketing headline.
 *
 * Future stages (entity resolution, relationship extraction) slot in before
 * `reservedFieldsStage`.
 */
export function buildDefaultPipeline(): Pipeline {
    return new Pipeline([
        nameExtractionStage,
        coreFieldsStage,
        canonicalNameStage,
        typeExtractionStage,
        reservedFieldsStage,
    ]);
}
