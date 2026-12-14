// ─── Core ────────────────────────────────────────────────────────────────────
export { Pipeline } from './pipeline.js';
export { buildDefaultPipeline } from './default_pipeline.js';
export { buildPipelineContext } from './context.js';
export { PIPELINE_FIELDS, type PipelineStage, type PipelineContext } from './types.js';

// ─── Stages ──────────────────────────────────────────────────────────────────
export { nameExtractionStage } from './stages/name_extraction_stage.js';
export { coreFieldsStage } from './stages/core_fields_stage.js';
export { canonicalNameStage } from './stages/canonical_name_stage.js';
export { typeExtractionStage } from './stages/type_extraction_stage.js';
export { reservedFieldsStage } from './stages/reserved_fields_stage.js';
