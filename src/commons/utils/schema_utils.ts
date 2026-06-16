import type { SchemaMapperEntry } from '../types/config.js';

/**
 * Extract the schema fields from data using the schemaMapper.
 * Maps API response fields to application schema fields.
 *
 * @param data - The raw data object to extract fields from.
 * @param schemaMapper - Array of key-value mappings (schemaField → dataField).
 * @returns A new object with mapped schema fields.
 */
export function getSchemaData(
    data: Record<string, unknown>,
    schemaMapper: SchemaMapperEntry[],
): Record<string, unknown> {
    const result: Record<string, unknown> = {};

    for (const entry of schemaMapper) {
        const schemaKey = Object.keys(entry)[0]!;
        const dataKey = entry[schemaKey]!;

        let value: unknown;

        if (Array.isArray(dataKey)) {
            // Traverse nested path: e.g. ['pagemap', 'cse_image', 'src']
            value = dataKey.reduce<unknown>((acc, key) => {
                if (acc === null || acc === undefined) return null;
                if (Array.isArray(acc)) return (acc[0] as Record<string, unknown>)?.[key] ?? null;
                if (typeof acc === 'object') return (acc as Record<string, unknown>)[key] ?? null;
                return null;
            }, data);
        } else {
            value = data[dataKey];
        }

        result[schemaKey] = value === undefined || value === null ? null : value;
    }

    return result;
}
