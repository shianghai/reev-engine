import type { WorkerTask, SchemaMapperEntry } from '../types/config.js';
import { config } from '../config.js';
import type { PipelineContext } from './types.js';

/** Finds the `schemaMapper` entry that maps some raw field onto `name`. */
function findNameMapping(schemaMapper: SchemaMapperEntry[]): string | string[] | undefined {
    for (const entry of schemaMapper) {
        if (Object.prototype.hasOwnProperty.call(entry, 'name')) {
            return entry['name'];
        }
    }
    return undefined;
}

/**
 * Builds the read-only pipeline context for one worker task. Derives the
 * behaviour type, base category, per-endpoint subcategory, and the `name`
 * schemaMapper entry so stages don't have to reach into the plugin config.
 */
export function buildPipelineContext(task: WorkerTask): PipelineContext {
    const behaviorType = task.pluginConfig.behavior?.type === 'ai_enriched' ? 'ai_enriched' : 'standard';
    const schemaMapper = task.schemaMapper ?? [];
    const endpoint = task.pluginEndpoint as { category?: string; subcategory?: string };

    return {
        searchId: task.searchId,
        apiName: task.apiName,
        endpointName: task.endPointName,
        query: task.query,
        behaviorType,
        category: endpoint.category || task.categoryName,
        subcategory: endpoint.subcategory,
        schemaMapper,
        nameMapping: findNameMapping(schemaMapper),
        aiEnabled: !!config.AI_API_KEY,
    };
}
