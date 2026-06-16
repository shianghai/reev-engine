/**
 * Converts declarative schema field definitions from plugin manifests
 * into Mongoose Schema instances.
 */

import { Schema } from 'mongoose';
import type { PluginSchema } from './types.js';

const TYPE_MAP: Record<string, unknown> = {
    'String': String,
    'Number': Number,
    'Boolean': Boolean,
    'Date': Date,
    '[String]': [String],
    '[Number]': [Number],
};

/**
 * Build a Mongoose Schema from a plugin's declarative field definitions.
 *
 * @example
 * buildSchema({ title: 'String', count: 'Number', tags: '[String]' })
 * // → new Schema({ title: String, count: Number, tags: [String] })
 */
export function buildSchema(fields: Record<string, string>): Schema {
    const definition: Record<string, unknown> = {};

    for (const [fieldName, fieldType] of Object.entries(fields)) {
        const mongooseType = TYPE_MAP[fieldType];
        if (!mongooseType) {
            throw new Error(`Unknown schema field type "${fieldType}" for field "${fieldName}". Valid types: ${Object.keys(TYPE_MAP).join(', ')}`);
        }
        definition[fieldName] = mongooseType;
    }

    return new Schema(definition, { _id: false, strict: false });
}

/**
 * Build Mongoose schemas for all schemas defined in a plugin manifest.
 * Returns a map of categoryKey → Schema.
 */
export function buildPluginSchemas(schemas: PluginSchema[]): Map<string, { schema: Schema; description: string }> {
    const result = new Map<string, { schema: Schema; description: string }>();

    for (const s of schemas) {
        const schema = buildSchema(s.fields as Record<string, string>);
        result.set(s.key, { schema, description: s.description });
    }

    return result;
}
