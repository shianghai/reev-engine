/**
 * Entity / knowledge-graph types.
 *
 * The engine treats every persisted item as an *entity* whose identity (`id`)
 * is separate from its display (`name` / `canonicalName`). Classification
 * (`category` + `subcategory` + `confidence`) happens up front; enrichment
 * (aliases, canonical name, relationships) is filled in incrementally by later
 * pipeline stages — the fields are reserved now so the schema is stable.
 */

/** Confidence-derived review state for an entity's classification. */
export type EntityStatus = 'ok' | 'needs_review' | 'unknown';

/**
 * A directed edge in the future knowledge graph, e.g.
 * `{ type: 'manufactured_by', targetName: 'Apple' }` or
 * `{ type: 'variant_of', targetName: 'iPhone 17 Pro' }`.
 *
 * Reserved for the relationships pipeline — not populated yet. `targetId` links
 * to another entity's stable `id` once resolution exists; `targetName` is the
 * raw observed name in the meantime.
 */
export interface Relationship {
    /** Edge label: manufactured_by, created_by, part_of, variant_of, successor_of, belongs_to, … */
    type: string;
    /** Stable id of the target entity, once entity resolution has linked it. */
    targetId?: string;
    /** Raw observed name of the target, before resolution. */
    targetName?: string;
    /** Edge direction relative to this entity. Default: 'out'. */
    direction?: 'out' | 'in';
    /** Extractor confidence for this edge (0–1). */
    confidence?: number;
    /** Which source/stage produced the edge. */
    source?: string;
    metadata?: Record<string, unknown>;
}
