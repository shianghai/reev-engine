/**
 * Central plugin registry — loads, stores, and provides plugin configs.
 * Acts as the bridge between the YAML plugin system and the engine.
 */

import { loadPlugins, type LoadedPlugin } from './plugin_loader.js';
import { buildPluginSchemas } from './schema_builder.js';
import { registerSchema, unregisterSchema } from '../schemas/schema_registry.js';
import { CredentialManager } from './credential_manager.js';
import logger from '../utils/logger.js';
import type { PluginManifest, PluginEndpoint } from './types.js';
import type { ApiCategory, SchemaMapperEntry, TrustScoreConfig } from '../types/config.js';

export interface PluginReloadResult {
    added: string[];
    removed: string[];
    modified: string[];
}

interface RegisteredPlugin {
    manifest: PluginManifest;
    filePath: string;
    schemaKeys: string[];
}

export class PluginRegistry {
    private plugins = new Map<string, RegisteredPlugin>();
    private pluginsDir: string;

    constructor(pluginsDir: string) {
        this.pluginsDir = pluginsDir;
    }

    /**
     * Load all plugins from the plugins directory.
     * Registers schemas and pre-fetches OAuth2 tokens.
     */
    async loadAll(): Promise<void> {
        const loaded = loadPlugins(this.pluginsDir);
        const credManager = CredentialManager.getInstance(this.pluginsDir);

        for (const lp of loaded) {
            if (lp.disabled) {
                logger.warn({ plugin: lp.manifest.name, reason: lp.disabledReason }, 'Plugin disabled');
                continue;
            }

            await this.registerPlugin(lp, credManager);
        }

        logger.info(
            { plugins: Array.from(this.plugins.keys()) },
            `Plugin registry loaded ${this.plugins.size} plugin(s)`,
        );
    }

    /**
     * Re-scan plugins directory and diff with current state.
     */
    async reload(): Promise<PluginReloadResult> {
        const result: PluginReloadResult = { added: [], removed: [], modified: [] };
        const loaded = loadPlugins(this.pluginsDir);
        const credManager = CredentialManager.getInstance(this.pluginsDir);

        const newPluginNames = new Set<string>();

        for (const lp of loaded) {
            if (lp.disabled) continue;

            const name = lp.manifest.name;
            newPluginNames.add(name);

            const existing = this.plugins.get(name);
            if (!existing) {
                // New plugin
                await this.registerPlugin(lp, credManager);
                result.added.push(name);
            } else if (JSON.stringify(existing.manifest) !== JSON.stringify(lp.manifest)) {
                // Modified plugin
                this.unregisterPlugin(name);
                await this.registerPlugin(lp, credManager);
                result.modified.push(name);
            }
        }

        // Removed plugins
        for (const name of this.plugins.keys()) {
            if (!newPluginNames.has(name)) {
                this.unregisterPlugin(name);
                result.removed.push(name);
            }
        }

        if (result.added.length || result.removed.length || result.modified.length) {
            logger.info({ result }, 'Plugin registry reloaded');
        }

        return result;
    }

    /**
     * Get all loaded plugin configs in a shape compatible with the engine.
     * Returns API categories where each plugin is a category with one apiList entry.
     */
    getApiCategories(): ApiCategory[] {
        const categories: ApiCategory[] = [];

        for (const [, reg] of this.plugins) {
            const m = reg.manifest;
            categories.push({
                name: m.name,
                apiList: [{
                    name: m.displayName,
                    apiKey: '', // Resolved by CredentialManager at request time
                    baseUrl: m.baseUrl,
                    _idProps: m.idProps,
                    modulePath: '', // Not used for plugin-based wrappers
                    trustScore: m.trustScore as TrustScoreConfig,
                    endPointNames: m.endpoints.map((ep) => ep.name),
                    schemaMapper: this.flattenSchemaMapper(m),
                }],
            });
        }

        return categories;
    }

    /**
     * Get the full manifest for a specific plugin.
     */
    getPluginConfig(pluginName: string): PluginManifest | undefined {
        return this.plugins.get(pluginName)?.manifest;
    }

    /**
     * Get the endpoint config for a specific plugin + endpoint.
     */
    getEndpointConfig(pluginName: string, endpointName: string): PluginEndpoint | undefined {
        const manifest = this.plugins.get(pluginName)?.manifest;
        return manifest?.endpoints.find((ep) => ep.name === endpointName);
    }

    /**
     * Get all loaded plugin names.
     */
    getPluginNames(): string[] {
        return Array.from(this.plugins.keys());
    }

    /**
     * Check if a plugin is loaded.
     */
    hasPlugin(name: string): boolean {
        return this.plugins.has(name);
    }

    // ─── Internal ────────────────────────────────────────────────────────

    private async registerPlugin(lp: LoadedPlugin, credManager: CredentialManager): Promise<void> {
        const m = lp.manifest;
        const schemaKeys: string[] = [];

        // Register schemas
        const schemas = buildPluginSchemas(m.schemas);
        for (const [key, entry] of schemas) {
            if (registerSchema(key, entry.schema, entry.description)) {
                schemaKeys.push(key);
            }
        }

        // Pre-fetch OAuth2 tokens
        if (m.auth.type === 'oauth2') {
            try {
                await credManager.reloadCredentials(m.name, m.auth);
            } catch (err) {
                logger.error({ plugin: m.name, err }, 'Failed to pre-fetch OAuth2 token');
            }
        }

        this.plugins.set(m.name, { manifest: m, filePath: lp.filePath, schemaKeys });
    }

    private unregisterPlugin(name: string): void {
        const reg = this.plugins.get(name);
        if (!reg) return;

        // Unregister schemas
        for (const key of reg.schemaKeys) {
            unregisterSchema(key);
        }

        // Invalidate credentials
        CredentialManager.getInstance().invalidateToken(name);

        this.plugins.delete(name);
        logger.info({ plugin: name }, 'Plugin unregistered');
    }

    private flattenSchemaMapper(manifest: PluginManifest): SchemaMapperEntry[] {
        // Merge all endpoint schema mappers into a flat list
        const mappers: SchemaMapperEntry[] = [];
        for (const ep of manifest.endpoints) {
            if (ep.schemaMapper) {
                mappers.push(...ep.schemaMapper);
            }
        }
        return mappers;
    }
}

export default PluginRegistry;
