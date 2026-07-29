import { Pipeline } from './pipeline.js';
import { nameExtractionStage } from './stages/name_extraction_stage.js';
import { typeExtractionStage } from './stages/type_extraction_stage.js';
import { reservedFieldsStage } from './stages/reserved_fields_stage.js';

/**
 * The engine's default item-processing pipeline.
 *
 * THIS IS THE PLUG-IN POINT: add or reorder stages here. Order matters —
 * `extract-type` reads the name that `extract-name` sets, and `reserved-fields`
 * runs last to default the knowledge-graph fields.
 *
 * Future stages (entity resolution, canonical-name/alias enrichment,
 * relationship extraction) slot in before `reservedFieldsStage`.
 */
export function buildDefaultPipeline(): Pipeline {
    return new Pipeline([
        nameExtractionStage,
        typeExtractionStage,
        reservedFieldsStage,
    ]);
}
