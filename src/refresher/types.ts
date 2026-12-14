/**
 * How a stale entity gets refreshed, cheapest first:
 *  - `detail`  the plugin endpoint's `detail` block fetches the one record
 *  - `recrawl` an `ai_enriched` source's page is crawled again
 *  - `search`  re-run the phrase that found it (always applicable)
 */
export type RefreshStrategy = 'detail' | 'recrawl' | 'search';

/** One entity due for refresh, built by the scheduler and run in-process. */
export interface RefreshJob {
    /** Mongo `_id` of the entity, as a string. */
    entityId: string;
    /** The entity's `sourceName` (the plugin's display name). */
    sourceName: string;
    /** Where to start in the strategy chain; `auto` lets the executor decide. */
    strategy: RefreshStrategy | 'auto';
}
