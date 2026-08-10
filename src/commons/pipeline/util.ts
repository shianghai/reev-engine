import type { PipelineContext } from './types.js';

/**
 * Resolves a value from an object using a string key or a nested path array
 * (e.g. `['pagemap', 'cse_image', 'src']`), mirroring the traversal used by
 * `schema_utils.getSchemaData` / `generic_wrapper.resolvePath` — arrays are
 * traversed via their first element.
 */
export function resolvePath(obj: unknown, path: string | string[]): unknown {
    if (typeof path === 'string') {
        if (obj == null || typeof obj !== 'object') return undefined;
        return (obj as Record<string, unknown>)[path];
    }
    return path.reduce<unknown>((acc, key) => {
        if (acc == null) return undefined;
        if (Array.isArray(acc)) return (acc[0] as Record<string, unknown>)?.[key];
        if (typeof acc === 'object') return (acc as Record<string, unknown>)[key];
        return undefined;
    }, obj);
}

/**
 * True once the current pipeline run has spent its wall-clock budget. Stages
 * that make one network call per item check this between items so they stop at
 * the deadline instead of being abandoned mid-loop by the runner.
 */
export function budgetExhausted(ctx: PipelineContext): boolean {
    return typeof ctx.deadline === 'number' && Date.now() >= ctx.deadline;
}

/** Returns a trimmed non-empty string, else undefined. */
export function cleanString(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Assembles a small text blob (title / name / description / snippet) from an
 * item for a cheap AI extraction call. Returns undefined if nothing usable.
 */
export function itemTextContent(item: Record<string, unknown>): string | undefined {
    const extracted = (item['_extractedData'] ?? {}) as Record<string, unknown>;
    const parts = [
        cleanString(extracted['name']) ?? cleanString(item['name']),
        cleanString(extracted['title']) ?? cleanString(item['title']),
        cleanString(item['snippet']),
        cleanString(extracted['description']) ?? cleanString(item['description']) ?? cleanString(item['overview']),
        cleanString(item['link']) ?? cleanString(item['url']),
    ].filter((p): p is string => Boolean(p));

    if (parts.length === 0) return undefined;
    return parts.join('\n').slice(0, 800);
}
