// ─── Client ──────────────────────────────────────────────────────────────────
export { anthropic, AI_MODEL, AI_MAX_TOKENS } from './client.js';

// ─── Core Extraction ─────────────────────────────────────────────────────────
export { extract, type ExtractionOptions } from './extract.js';

// ─── Cache ───────────────────────────────────────────────────────────────────
export { getCachedExtraction, setCachedExtraction } from './cache.js';

// ─── Reusable Schemas ────────────────────────────────────────────────────────
export { MediaMetadataSchema, type MediaMetadata } from './schemas/media.schema.js';
export { StreamingSourceSchema, type StreamingSource } from './schemas/source.schema.js';
