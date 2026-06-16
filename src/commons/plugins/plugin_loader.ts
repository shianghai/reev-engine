/**
 * Scans the plugins/ directory, parses YAML manifests, validates them,
 * and returns an array of validated PluginManifest objects.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { validateManifest } from './manifest_validator.js';
import { resolvePlaceholders, collectReferencedEnvVars } from './placeholder_resolver.js';
import logger from '../utils/logger.js';
import type { PluginManifest } from './types.js';

export interface LoadedPlugin {
    manifest: PluginManifest;
    filePath: string;
    disabled: boolean;
    disabledReason?: string;
}

/**
 * Load all plugin manifests from a directory.
 * Each plugin must be in a subdirectory with a `plugin.yaml` file.
 */
export function loadPlugins(pluginsDir: string): LoadedPlugin[] {
    const loaded: LoadedPlugin[] = [];

    if (!fs.existsSync(pluginsDir)) {
        logger.warn({ pluginsDir }, 'Plugins directory does not exist');
        return loaded;
    }

    const entries = fs.readdirSync(pluginsDir, { withFileTypes: true });

    for (const entry of entries) {
        if (!entry.isDirectory()) continue;

        const manifestPath = path.join(pluginsDir, entry.name, 'plugin.yaml');
        if (!fs.existsSync(manifestPath)) {
            logger.debug({ dir: entry.name }, 'No plugin.yaml found, skipping');
            continue;
        }

        try {
            const raw = fs.readFileSync(manifestPath, 'utf-8');
            const parsedRaw = withAuthDefault(parseYaml(raw) as unknown);

            const validation = validateManifest(parsedRaw);

            if (!validation.valid) {
                logger.error(
                    { plugin: entry.name, errors: validation.errors },
                    'Invalid plugin manifest, skipping',
                );
                loaded.push({
                    manifest: parsedRaw as PluginManifest,
                    filePath: manifestPath,
                    disabled: true,
                    disabledReason: `Validation errors: ${validation.errors.join('; ')}`,
                });
                continue;
            }

            // Resolve `${{env.VAR}}` placeholders throughout the manifest. Other
            // placeholder namespaces (e.g. `${{auth}}`) are left intact for
            // runtime substitution by the request builder.
            const referencedEnvVars = collectReferencedEnvVars(parsedRaw);
            const manifest = resolvePlaceholders(parsedRaw) as PluginManifest;

            // Check if the plugin is explicitly disabled in its manifest
            if (manifest.enabled === false) {
                logger.info({ plugin: manifest.name }, 'Plugin is disabled via manifest');
                loaded.push({
                    manifest,
                    filePath: manifestPath,
                    disabled: true,
                    disabledReason: 'Disabled in plugin manifest (enabled: false)',
                });
                continue;
            }

            // Check for missing env vars that would disable the plugin
            const missingEnvVars = [
                ...checkRequiredEnvVars(manifest),
                ...referencedEnvVars.filter((name) => !process.env[name]),
            ];
            if (missingEnvVars.length > 0) {
                const reason = `Missing env vars: ${missingEnvVars.join(', ')}`;
                logger.warn({ plugin: manifest.name, missingEnvVars }, reason);
                loaded.push({
                    manifest,
                    filePath: manifestPath,
                    disabled: true,
                    disabledReason: reason,
                });
                continue;
            }

            logger.info({ plugin: manifest.name, version: manifest.version }, 'Plugin loaded');
            loaded.push({ manifest, filePath: manifestPath, disabled: false });
        } catch (err) {
            logger.error({ plugin: entry.name, err }, 'Failed to parse plugin.yaml');
            loaded.push({
                manifest: { name: entry.name } as PluginManifest,
                filePath: manifestPath,
                disabled: true,
                disabledReason: `Parse error: ${(err as Error).message}`,
            });
        }
    }

    return loaded;
}

/**
 * Check that all required env vars for a plugin's auth config are set.
 * Returns an array of missing env var names.
 */
/**
 * If the parsed manifest has no `auth` block, inject a default `{ type: 'none' }`
 * so plugins that authenticate purely via `${{env.X}}` placeholders in `params`
 * (or that need no auth at all) pass validation and have their placeholders
 * resolved at load time.
 */
function withAuthDefault(parsed: unknown): unknown {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return parsed;
    const obj = parsed as Record<string, unknown>;
    if (obj['auth'] === undefined) obj['auth'] = { type: 'none' };
    return obj;
}

function checkRequiredEnvVars(manifest: PluginManifest): string[] {
    const missing: string[] = [];
    const { auth } = manifest;
    if (!auth) return missing;

    if (['query_param', 'bearer', 'header'].includes(auth.type) && auth.envVar) {
        if (!process.env[auth.envVar]) missing.push(auth.envVar);
    }

    if (auth.type === 'basic' && auth.basic) {
        if (!process.env[auth.basic.usernameEnvVar]) missing.push(auth.basic.usernameEnvVar);
        if (!process.env[auth.basic.passwordEnvVar]) missing.push(auth.basic.passwordEnvVar);
    }

    if (auth.type === 'oauth2' && auth.oauth2) {
        if (!process.env[auth.oauth2.clientIdEnvVar]) missing.push(auth.oauth2.clientIdEnvVar);
        if (!process.env[auth.oauth2.clientSecretEnvVar]) missing.push(auth.oauth2.clientSecretEnvVar);
        if (auth.oauth2.grantType === 'authorization_code' && auth.oauth2.refreshTokenEnvVar) {
            if (!process.env[auth.oauth2.refreshTokenEnvVar]) missing.push(auth.oauth2.refreshTokenEnvVar);
        }
    }

    return missing;
}

/**
 * Load a single plugin manifest from a file path.
 */
export function loadSinglePlugin(manifestPath: string): LoadedPlugin | null {
    if (!fs.existsSync(manifestPath)) return null;

    try {
        const raw = fs.readFileSync(manifestPath, 'utf-8');
        const parsedRaw = withAuthDefault(parseYaml(raw) as unknown);
        const validation = validateManifest(parsedRaw);

        if (!validation.valid) {
            return {
                manifest: parsedRaw as PluginManifest,
                filePath: manifestPath,
                disabled: true,
                disabledReason: `Validation errors: ${validation.errors.join('; ')}`,
            };
        }

        const referencedEnvVars = collectReferencedEnvVars(parsedRaw);
        const manifest = resolvePlaceholders(parsedRaw) as PluginManifest;
        const missingEnvVars = [
            ...checkRequiredEnvVars(manifest),
            ...referencedEnvVars.filter((name) => !process.env[name]),
        ];

        return {
            manifest,
            filePath: manifestPath,
            disabled: missingEnvVars.length > 0,
            disabledReason: missingEnvVars.length > 0
                ? `Missing env vars: ${missingEnvVars.join(', ')}`
                : undefined,
        };
    } catch (err) {
        return {
            manifest: { name: path.basename(path.dirname(manifestPath)) } as PluginManifest,
            filePath: manifestPath,
            disabled: true,
            disabledReason: `Parse error: ${(err as Error).message}`,
        };
    }
}
