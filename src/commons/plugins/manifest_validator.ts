/**
 * Runtime validation for parsed YAML plugin manifests.
 */

import type { PluginManifest } from './types.js';
import { isValidCategoryKey, getCategoryFields } from '../schemas/schema_registry.js';
import { isKnownTier, knownTiers } from '../quality/tier_defaults.js';
import logger from '../utils/logger.js';

/** Sentinel category for AI-classified endpoints: the schema is chosen at runtime. */
export const INFERENCED_CATEGORY = 'inferenced';

/**
 * Category an `inferenced` endpoint's results are stored under when runtime
 * classification produces nothing (AI disabled, crawl failed, provider error).
 *
 * The sentinel must never reach the database: it backs no schema, so a record
 * carrying it can be neither validated nor scored against one, and it is not a
 * value any consumer of `/api/categories` will recognise. `google` is the
 * registry's designated generic web-page category — a crawled search result
 * that couldn't be classified is precisely that.
 */
export const INFERENCED_FALLBACK_CATEGORY = 'google';

export interface ValidationResult {
    valid: boolean;
    errors: string[];
    warnings: string[];
}

const VALID_AUTH_TYPES = ['query_param', 'bearer', 'header', 'basic', 'oauth2', 'none'] as const;
const VALID_PAGINATION_TYPES = ['page', 'offset', 'cursor'] as const;
const VALID_SCHEMA_FIELD_TYPES = ['String', 'Number', 'Boolean', 'Date', '[String]', '[Number]'] as const;
const VALID_GRANT_TYPES = ['client_credentials', 'authorization_code'] as const;

function isValidUrl(url: string): boolean {
    try {
        new URL(url);
        return true;
    } catch {
        return false;
    }
}

function checkEnvVar(envVarName: string, warnings: string[]): void {
    if (!process.env[envVarName]) {
        warnings.push(`Environment variable "${envVarName}" is not set`);
    }
}

/**
 * Reserved top-level entity fields that a schemaMapper may target even though
 * they aren't part of a category's itemInfo schema — they map onto the entity's
 * own columns (e.g. the display `name`).
 *
 * The four core fields are here so a source can supply them regardless of its
 * category: `MovieSchema` declares no `url`, but a movie still has one, and
 * warning about a mapping the entity model explicitly asks for would be noise.
 */
const RESERVED_ENTITY_MAPPER_FIELDS = new Set([
    'name', 'subcategory', 'description', 'image_url', 'url',
]);

/**
 * The core entity fields every source should supply, keyed by the conventional
 * `schemaMapper` target. With these four an entity renders from any source
 * without per-plugin knowledge.
 *
 * Aliases mirror `core_fields_stage`'s resolution ladder: a manifest that maps
 * `overview` or `snippet` under its own name still satisfies `description`.
 */
const CORE_FIELD_ALIASES: Record<string, string[]> = {
    name: ['name', 'title', 'full_name'],
    description: ['description', 'overview', 'snippet', 'summary', 'abstract', 'excerpt'],
    image_url: ['image_url', 'poster_path', 'thumbnail_url', 'profile_path', 'image'],
    url: ['url', 'link', 'product_url', 'permalink', 'display_url'],
};

/**
 * Checks that each core entity field is resolvable from the endpoint's mapper.
 *
 * Only `name` is an error, and only for standard sources: it is the one field
 * with no runtime fallback (`ai_enriched` sources get theirs from AI extraction
 * at runtime). The other three are warnings on purpose — erroring on them would
 * make every currently shipped plugin fail validation, and a validator that
 * rejects the existing plugin set is a validator people disable.
 */
function checkCoreEntityFields(
    endpointName: unknown,
    schemaMapper: Record<string, unknown>[],
    aiEnriched: boolean,
    errors: string[],
    warnings: string[],
): void {
    const mapped = new Set<string>();
    for (const entry of schemaMapper) {
        if (entry && typeof entry === 'object') {
            for (const key of Object.keys(entry)) mapped.add(key);
        }
    }

    for (const [field, aliases] of Object.entries(CORE_FIELD_ALIASES)) {
        if (aliases.some((alias) => mapped.has(alias))) continue;

        const message =
            `Endpoint "${String(endpointName)}": no schemaMapper entry resolves the core entity field `
            + `"${field}" (tried: ${aliases.join(', ')})`;

        if (field === 'name' && !aiEnriched) {
            errors.push(message);
        } else if (field === 'name') {
            warnings.push(`${message} — AI extraction supplies it at runtime`);
        } else {
            warnings.push(message);
        }
    }
}

/** Warn for any schemaMapper target field not present in the resolved schema. */
function warnUnknownMapperFields(
    name: unknown,
    schemaMapper: Record<string, unknown>[],
    knownFields: string[],
    category: string,
    warnings: string[],
): void {
    const known = new Set(knownFields);
    for (const entry of schemaMapper) {
        if (!entry || typeof entry !== 'object') continue;
        for (const targetField of Object.keys(entry)) {
            if (RESERVED_ENTITY_MAPPER_FIELDS.has(targetField)) continue;
            if (!known.has(targetField)) {
                warnings.push(
                    `Endpoint "${name}": schemaMapper field "${targetField}" is not defined in the "${category}" schema`,
                );
            }
        }
    }
}

/**
 * Validate a plugin's own `schemas` block. These are only used as a fallback
 * for `persist: false` plugins — for persisted plugins they are ignored (the
 * schema registry is authoritative), so their presence is flagged.
 */
function validatePluginSchemas(
    schemas: Array<Record<string, unknown>>,
    persist: boolean,
    errors: string[],
    warnings: string[],
): void {
    if (schemas.length === 0) return;

    if (persist) {
        warnings.push(
            'Plugin-defined "schemas" are ignored when persist is true — persisted ' +
            'results map into schema-registry categories. Remove them or set persist: false.',
        );
    }

    for (const s of schemas) {
        if (typeof s['key'] !== 'string') errors.push('Each schema must have a "key" string');
        if (typeof s['description'] !== 'string') errors.push('Each schema must have a "description" string');

        const fields = s['fields'] as Record<string, unknown> | undefined;
        if (fields && typeof fields === 'object') {
            for (const [fieldName, fieldType] of Object.entries(fields)) {
                const typeStr = typeof fieldType === 'string' ? fieldType : String(fieldType);
                if (!VALID_SCHEMA_FIELD_TYPES.includes(typeStr as typeof VALID_SCHEMA_FIELD_TYPES[number])) {
                    warnings.push(`Schema "${String(s['key'])}": unknown field type "${typeStr}" for field "${fieldName}"`);
                }
            }
        }
    }
}

/** Validates an endpoint's optional `detail` block (single-entity re-fetch). */
export function validateDetailBlock(endpointName: unknown, detail: unknown, errors: string[]): void {
    const label = `Endpoint "${String(endpointName)}": detail`;
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) {
        errors.push(`${label} must be an object`);
        return;
    }
    const d = detail as Record<string, unknown>;

    if (typeof d['path'] !== 'string' || !d['path'].trim()) {
        errors.push(`${label}.path is required`);
    } else if (!d['path'].includes('{id}')) {
        errors.push(`${label}.path must contain the "{id}" placeholder`);
    }
    if (typeof d['idFrom'] !== 'string' || !d['idFrom'].trim()) {
        errors.push(`${label}.idFrom is required (dot path on the stored entity, e.g. "itemInfo.id")`);
    }
    if (d['idPattern'] !== undefined) {
        if (typeof d['idPattern'] !== 'string') {
            errors.push(`${label}.idPattern must be a string`);
        } else {
            try {
                // `pattern|` always matches the empty string, so the result's length
                // is the number of capture groups + 1 without needing an input.
                const groups = (new RegExp(`${d['idPattern']}|`).exec('')?.length ?? 1) - 1;
                if (groups < 1) errors.push(`${label}.idPattern needs a capture group`);
            } catch {
                errors.push(`${label}.idPattern is not a valid regular expression`);
            }
        }
    }
    if (d['method'] !== undefined && d['method'] !== 'GET') {
        errors.push(`${label}.method must be "GET"`);
    }
    if (d['params'] !== undefined && (typeof d['params'] !== 'object' || d['params'] === null || Array.isArray(d['params']))) {
        errors.push(`${label}.params must be an object of strings`);
    }
    const rp = d['responsePath'];
    if (rp !== undefined && typeof rp !== 'string' && !(Array.isArray(rp) && rp.every((x) => typeof x === 'string'))) {
        errors.push(`${label}.responsePath must be a string or string array`);
    }
}

/**
 * Validate an endpoint's `category` / `schemaMapper` under the persistence policy:
 *
 *   - **persist: true** — results are written to the shared `entities`
 *     collection, so the endpoint MUST provide a `schemaMapper`, and its
 *     `category` must be a schema-registry category (or "inferenced" for AI
 *     classification). schemaMapper fields are checked against that registry schema.
 *   - **persist: false** — results are returned live and never stored, so the
 *     plugin may define its own `schemas` in the manifest and reference one by
 *     `category`. schemaMapper (if present) is checked against that local schema.
 *
 * schemaMapper field mismatches are warnings (built-in schemas are non-strict).
 */
function validateEndpointCategory(
    ep: Record<string, unknown>,
    persist: boolean,
    pluginSchemas: Array<Record<string, unknown>>,
    errors: string[],
    warnings: string[],
    aiEnriched = false,
): void {
    const name = ep['name'];
    const category = ep['category'];

    if (typeof category !== 'string' || category.trim().length === 0) {
        errors.push(`Endpoint "${name}": "category" is required`);
        return;
    }

    const schemaMapper = Array.isArray(ep['schemaMapper']) ? (ep['schemaMapper'] as Record<string, unknown>[]) : null;

    // Every source, persisted or not, should supply the core entity fields: the
    // live/direct path renders them too.
    if (schemaMapper) checkCoreEntityFields(name, schemaMapper, aiEnriched, errors, warnings);

    if (persist) {
        // Persisted sources must always provide a schemaMapper.
        if (!schemaMapper || schemaMapper.length === 0) {
            errors.push(`Endpoint "${name}": schemaMapper is required when persist is true`);
        }
        if (category === INFERENCED_CATEGORY) return; // AI classifies into a registry schema at runtime
        if (!isValidCategoryKey(category)) {
            errors.push(
                `Endpoint "${name}": category "${category}" is not a registered schema. ` +
                `Use "${INFERENCED_CATEGORY}" for AI-classified sources, or a schema registry category ` +
                `(a plugin-defined schema is only allowed when persist is false).`,
            );
            return;
        }
        const fields = getCategoryFields(category);
        if (fields && schemaMapper) warnUnknownMapperFields(name, schemaMapper, Object.keys(fields), category, warnings);
        return;
    }

    // persist === false: may fall back to a schema defined in this manifest.
    if (category === INFERENCED_CATEGORY) return;

    const registryFields = getCategoryFields(category);
    const localSchema = pluginSchemas.find((s) => s?.['key'] === category);
    if (!registryFields && !localSchema) {
        errors.push(
            `Endpoint "${name}": category "${category}" is not a registered schema ` +
            `or a schema defined in this plugin's "schemas".`,
        );
        return;
    }

    if (schemaMapper) {
        const knownFields = registryFields
            ? Object.keys(registryFields)
            : Object.keys((localSchema!['fields'] as Record<string, unknown>) ?? {});
        warnUnknownMapperFields(name, schemaMapper, knownFields, category, warnings);
    }
}

export function validateManifest(manifest: unknown): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!manifest || typeof manifest !== 'object') {
        return { valid: false, errors: ['Manifest must be a non-null object'], warnings };
    }

    const m = manifest as Record<string, unknown>;

    // ── Required string fields ──
    for (const field of ['name', 'displayName', 'version', 'baseUrl']) {
        if (typeof m[field] !== 'string' || (m[field] as string).trim().length === 0) {
            errors.push(`Missing or invalid required field: "${field}"`);
        }
    }

    if (typeof m['baseUrl'] === 'string' && !isValidUrl(m['baseUrl'] as string)) {
        errors.push(`"baseUrl" is not a valid URL: ${m['baseUrl']}`);
    }

    // ── Enabled (optional boolean) ──
    if (m['enabled'] !== undefined && typeof m['enabled'] !== 'boolean') {
        errors.push(`"enabled" must be a boolean if provided`);
    }

    // ── Auth ──
    if (!m['auth'] || typeof m['auth'] !== 'object') {
        errors.push('Missing required field: "auth"');
    } else {
        const auth = m['auth'] as Record<string, unknown>;
        const authType = auth['type'] as string;

        if (!VALID_AUTH_TYPES.includes(authType as typeof VALID_AUTH_TYPES[number])) {
            errors.push(`Invalid auth.type: "${authType}". Must be one of: ${VALID_AUTH_TYPES.join(', ')}`);
        }

        if (['query_param', 'bearer', 'header'].includes(authType)) {
            if (typeof auth['envVar'] !== 'string') {
                errors.push(`auth.envVar is required for auth.type "${authType}"`);
            } else {
                checkEnvVar(auth['envVar'] as string, warnings);
            }
        }

        if (authType === 'basic') {
            const basic = auth['basic'] as Record<string, unknown> | undefined;
            if (!basic || typeof basic !== 'object') {
                errors.push('auth.basic config is required for auth.type "basic"');
            } else {
                if (typeof basic['usernameEnvVar'] !== 'string') {
                    errors.push('auth.basic.usernameEnvVar is required');
                } else {
                    checkEnvVar(basic['usernameEnvVar'] as string, warnings);
                }
                if (typeof basic['passwordEnvVar'] !== 'string') {
                    errors.push('auth.basic.passwordEnvVar is required');
                } else {
                    checkEnvVar(basic['passwordEnvVar'] as string, warnings);
                }
            }
        }

        if (authType === 'oauth2') {
            const oauth2 = auth['oauth2'] as Record<string, unknown> | undefined;
            if (!oauth2 || typeof oauth2 !== 'object') {
                errors.push('auth.oauth2 config is required for auth.type "oauth2"');
            } else {
                if (!VALID_GRANT_TYPES.includes(oauth2['grantType'] as typeof VALID_GRANT_TYPES[number])) {
                    errors.push(`Invalid auth.oauth2.grantType: "${oauth2['grantType']}". Must be one of: ${VALID_GRANT_TYPES.join(', ')}`);
                }
                if (typeof oauth2['tokenUrl'] !== 'string' || !isValidUrl(oauth2['tokenUrl'] as string)) {
                    errors.push('auth.oauth2.tokenUrl must be a valid URL');
                }
                if (typeof oauth2['clientIdEnvVar'] !== 'string') {
                    errors.push('auth.oauth2.clientIdEnvVar is required');
                } else {
                    checkEnvVar(oauth2['clientIdEnvVar'] as string, warnings);
                }
                if (typeof oauth2['clientSecretEnvVar'] !== 'string') {
                    errors.push('auth.oauth2.clientSecretEnvVar is required');
                } else {
                    checkEnvVar(oauth2['clientSecretEnvVar'] as string, warnings);
                }

                if (oauth2['grantType'] === 'authorization_code') {
                    if (typeof oauth2['refreshTokenEnvVar'] !== 'string') {
                        errors.push('auth.oauth2.refreshTokenEnvVar is required for authorization_code grant');
                    } else {
                        checkEnvVar(oauth2['refreshTokenEnvVar'] as string, warnings);
                    }
                }
            }
        }
    }

    // ── Trust Score ──
    if (!m['trustScore'] || typeof m['trustScore'] !== 'object') {
        errors.push('Missing required field: "trustScore"');
    } else {
        const ts = m['trustScore'] as Record<string, unknown>;

        if (typeof ts['source'] !== 'number') {
            errors.push('trustScore.source must be a number');
        } else if (ts['source'] < 0 || ts['source'] > 10) {
            errors.push('trustScore.source must be between 0 and 10');
        }

        if (typeof ts['aiEnriched'] === 'number' && (ts['aiEnriched'] < 0 || ts['aiEnriched'] > 10)) {
            errors.push('trustScore.aiEnriched must be between 0 and 10');
        }

        // An unrecognised tier silently falls back to the lowest source profile,
        // so catch typos here rather than letting them quietly downgrade a source.
        if (typeof ts['tier'] !== 'string') {
            errors.push('trustScore.tier must be a string');
        } else if (!isKnownTier(ts['tier'])) {
            errors.push(`trustScore.tier "${ts['tier']}" is not a recognised tier (one of: ${knownTiers().join(', ')})`);
        }

        // ── Optional quality-model overrides (0–100) ──
        for (const key of ['reliability', 'authority'] as const) {
            const value = ts[key];
            if (value === undefined) continue;
            if (typeof value !== 'number' || value < 0 || value > 100) {
                errors.push(`trustScore.${key} must be a number between 0 and 100`);
            }
        }
        if (ts['independent'] !== undefined && typeof ts['independent'] !== 'boolean') {
            errors.push('trustScore.independent must be a boolean');
        }
        if (ts['refreshIntervalHours'] !== undefined
            && (typeof ts['refreshIntervalHours'] !== 'number' || ts['refreshIntervalHours'] <= 0)) {
            errors.push('trustScore.refreshIntervalHours must be a positive number');
        }
    }

    // ── idProps ──
    if (!Array.isArray(m['idProps']) || m['idProps'].length === 0) {
        errors.push('idProps must be a non-empty array of strings');
    }

    // ── Endpoints ──
    if (!Array.isArray(m['endpoints']) || m['endpoints'].length === 0) {
        errors.push('endpoints must be a non-empty array');
    } else {
        const persist = m['persist'] !== false; // default true
        // ai_enriched sources resolve `name` through AI extraction at runtime,
        // so a missing mapping is a warning for them rather than an error.
        const behavior = m['behavior'] as { type?: string } | undefined;
        const aiEnriched = behavior?.type === 'ai_enriched';
        const pluginSchemas = Array.isArray(m['schemas']) ? (m['schemas'] as Array<Record<string, unknown>>) : [];
        for (const ep of m['endpoints'] as Record<string, unknown>[]) {
            if (typeof ep['name'] !== 'string') errors.push('Each endpoint must have a "name" string');
            if (typeof ep['path'] !== 'string') errors.push('Each endpoint must have a "path" string');
            if (typeof ep['searchParam'] !== 'string') errors.push('Each endpoint must have a "searchParam" string');

            const pag = ep['pagination'] as Record<string, unknown> | undefined;
            if (!pag || typeof pag !== 'object') {
                errors.push(`Endpoint "${ep['name']}": pagination is required`);
            } else {
                if (!VALID_PAGINATION_TYPES.includes(pag['type'] as typeof VALID_PAGINATION_TYPES[number])) {
                    errors.push(`Endpoint "${ep['name']}": invalid pagination.type "${pag['type']}"`);
                }
                if (typeof pag['param'] !== 'string') {
                    errors.push(`Endpoint "${ep['name']}": pagination.param is required`);
                }
                if (!pag['responsePaths'] || typeof pag['responsePaths'] !== 'object') {
                    errors.push(`Endpoint "${ep['name']}": pagination.responsePaths is required`);
                }
            }

            // Validate transformer field
            if (ep['transformer'] !== undefined) {
                if (typeof ep['transformer'] !== 'string' || (ep['transformer'] as string).trim().length === 0) {
                    errors.push(`Endpoint "${ep['name']}": transformer must be a non-empty string`);
                }
            }

            if (ep['detail'] !== undefined) validateDetailBlock(ep['name'], ep['detail'], errors);

            // Validate optional subcategory field
            if (ep['subcategory'] !== undefined && typeof ep['subcategory'] !== 'string') {
                errors.push(`Endpoint "${ep['name']}": subcategory must be a string if provided`);
            }

            validateEndpointCategory(ep, persist, pluginSchemas, errors, warnings, aiEnriched);
        }

        // Plugin-defined schemas are only a valid fallback when persist is false.
        validatePluginSchemas(pluginSchemas, persist, errors, warnings);
    }

    const valid = errors.length === 0;
    if (!valid) {
        logger.warn({ errors, warnings }, `Plugin manifest validation failed`);
    } else if (warnings.length > 0) {
        logger.warn({ warnings }, `Plugin manifest validated with warnings`);
    }

    return { valid, errors, warnings };
}

/**
 * Type guard: checks if a validated object is a PluginManifest.
 */
export function isPluginManifest(obj: unknown): obj is PluginManifest {
    return validateManifest(obj).valid;
}
