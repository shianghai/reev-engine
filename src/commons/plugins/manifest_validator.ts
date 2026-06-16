/**
 * Runtime validation for parsed YAML plugin manifests.
 */

import type { PluginManifest } from './types.js';
import logger from '../utils/logger.js';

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
        if (typeof ts['source'] !== 'number') errors.push('trustScore.source must be a number');
        if (typeof ts['tier'] !== 'string') errors.push('trustScore.tier must be a string');
    }

    // ── idProps ──
    if (!Array.isArray(m['idProps']) || m['idProps'].length === 0) {
        errors.push('idProps must be a non-empty array of strings');
    }

    // ── Endpoints ──
    if (!Array.isArray(m['endpoints']) || m['endpoints'].length === 0) {
        errors.push('endpoints must be a non-empty array');
    } else {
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
        }
    }

    // ── Schemas ──
    if (m['schemas'] && Array.isArray(m['schemas'])) {
        for (const s of m['schemas'] as Record<string, unknown>[]) {
            if (typeof s['key'] !== 'string') errors.push('Each schema must have a "key" string');
            if (typeof s['description'] !== 'string') errors.push('Each schema must have a "description" string');

            const fields = s['fields'] as Record<string, unknown> | undefined;
            if (fields && typeof fields === 'object') {
                for (const [fieldName, fieldType] of Object.entries(fields)) {
                    const typeStr = typeof fieldType === 'string' ? fieldType : String(fieldType);
                    if (!VALID_SCHEMA_FIELD_TYPES.includes(typeStr as typeof VALID_SCHEMA_FIELD_TYPES[number])) {
                        warnings.push(`Schema "${s['key']}": unknown field type "${typeStr}" for field "${fieldName}"`);
                    }
                }
            }
        }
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
