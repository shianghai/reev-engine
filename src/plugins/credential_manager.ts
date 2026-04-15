/**
 * Centralized credential management for all plugin auth types.
 *
 * Handles static keys, basic auth, and OAuth2 token lifecycle
 * (fetch, cache, refresh, invalidation).
 */

import axios from 'axios';
import fs from 'node:fs';
import path from 'node:path';
import logger from '../utils/logger.js';
import type { PluginAuth } from './types.js';

interface TokenEntry {
    accessToken: string;
    expiresAt: number;
    refreshToken?: string;
}

/**
 * Singleton credential manager — lives on the main thread.
 * Workers request tokens via IPC; this class owns the cache.
 */
export class CredentialManager {
    private static instance: CredentialManager | null = null;
    private tokens = new Map<string, TokenEntry>();
    private refreshLocks = new Map<string, Promise<void>>();
    private staticCredentials = new Map<string, Record<string, string>>();
    private pluginsDir: string;

    private constructor(pluginsDir: string) {
        this.pluginsDir = pluginsDir;
    }

    static getInstance(pluginsDir?: string): CredentialManager {
        if (!CredentialManager.instance) {
            CredentialManager.instance = new CredentialManager(pluginsDir ?? './plugins');
        }
        return CredentialManager.instance;
    }

    static resetInstance(): void {
        CredentialManager.instance = null;
    }

    // ─── Public API ──────────────────────────────────────────────────────

    /**
     * Get auth headers for a request (bearer, basic, oauth2).
     */
    async getAuthHeaders(pluginName: string, auth: PluginAuth): Promise<Record<string, string>> {
        switch (auth.type) {
            case 'bearer': {
                const value = this.resolveEnvVar(auth.envVar!);
                return { Authorization: `Bearer ${value}` };
            }
            case 'header': {
                const value = this.resolveEnvVar(auth.envVar!);
                return { [auth.paramName ?? 'Authorization']: value };
            }
            case 'basic': {
                return this.getBasicAuthHeaders(auth);
            }
            case 'oauth2': {
                return this.getOAuth2Headers(pluginName, auth);
            }
            default:
                return {};
        }
    }

    /**
     * Get auth query params (for query_param auth type).
     */
    getAuthParams(_pluginName: string, auth: PluginAuth): Record<string, string> {
        if (auth.type === 'query_param' && auth.paramName && auth.envVar) {
            return { [auth.paramName]: this.resolveEnvVar(auth.envVar) };
        }
        return {};
    }

    /**
     * Force-refresh a token for a plugin (called on 401).
     */
    async refreshToken(pluginName: string, auth: PluginAuth): Promise<void> {
        // Prevent concurrent refresh storms with a lock
        const existing = this.refreshLocks.get(pluginName);
        if (existing) {
            await existing;
            return;
        }

        const refreshPromise = this.doRefreshToken(pluginName, auth);
        this.refreshLocks.set(pluginName, refreshPromise);

        try {
            await refreshPromise;
        } finally {
            this.refreshLocks.delete(pluginName);
        }
    }

    /**
     * Invalidate cached token for a plugin.
     */
    invalidateToken(pluginName: string): void {
        this.tokens.delete(pluginName);
        this.staticCredentials.delete(pluginName);
    }

    /**
     * Reload credentials for a plugin (on hot reload).
     */
    async reloadCredentials(pluginName: string, auth: PluginAuth): Promise<void> {
        this.invalidateToken(pluginName);
        if (auth.type === 'oauth2') {
            await this.fetchOAuth2Token(pluginName, auth);
        }
    }

    // ─── Basic Auth ──────────────────────────────────────────────────────

    private getBasicAuthHeaders(auth: PluginAuth): Record<string, string> {
        const username = this.resolveEnvVar(auth.basic!.usernameEnvVar);
        const password = this.resolveEnvVar(auth.basic!.passwordEnvVar);
        const encoded = Buffer.from(`${username}:${password}`).toString('base64');
        return { Authorization: `Basic ${encoded}` };
    }

    // ─── OAuth2 ──────────────────────────────────────────────────────────

    private async getOAuth2Headers(pluginName: string, auth: PluginAuth): Promise<Record<string, string>> {
        const cached = this.tokens.get(pluginName);

        if (cached && cached.expiresAt > Date.now()) {
            return { Authorization: `Bearer ${cached.accessToken}` };
        }

        // Token expired or not yet fetched
        await this.fetchOAuth2Token(pluginName, auth);
        const token = this.tokens.get(pluginName);
        if (!token) {
            throw new Error(`Failed to obtain OAuth2 token for plugin "${pluginName}"`);
        }
        return { Authorization: `Bearer ${token.accessToken}` };
    }

    private async fetchOAuth2Token(pluginName: string, auth: PluginAuth): Promise<void> {
        const oauth2 = auth.oauth2!;
        const clientId = this.resolveEnvVar(oauth2.clientIdEnvVar);
        const clientSecret = this.resolveEnvVar(oauth2.clientSecretEnvVar);

        if (oauth2.grantType === 'client_credentials') {
            await this.fetchClientCredentialsToken(pluginName, oauth2.tokenUrl, clientId, clientSecret, oauth2.scopes);
        } else if (oauth2.grantType === 'authorization_code') {
            await this.refreshAuthorizationCodeToken(pluginName, oauth2.tokenUrl, clientId, clientSecret);
        }
    }

    private async fetchClientCredentialsToken(
        pluginName: string,
        tokenUrl: string,
        clientId: string,
        clientSecret: string,
        scopes?: string[],
    ): Promise<void> {
        const params = new URLSearchParams();
        params.set('grant_type', 'client_credentials');
        if (scopes?.length) params.set('scope', scopes.join(' '));

        const response = await axios.post(tokenUrl, params.toString(), {
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
            },
        });

        const data = response.data as { access_token: string; expires_in: number };
        const safetyBufferMs = 60_000;

        this.tokens.set(pluginName, {
            accessToken: data.access_token,
            expiresAt: Date.now() + (data.expires_in * 1000) - safetyBufferMs,
        });

        logger.info({ plugin: pluginName }, 'OAuth2 client_credentials token acquired');
    }

    private async refreshAuthorizationCodeToken(
        pluginName: string,
        tokenUrl: string,
        clientId: string,
        clientSecret: string,
    ): Promise<void> {
        const cached = this.tokens.get(pluginName);
        let refreshToken = cached?.refreshToken ?? this.loadPersistedRefreshToken(pluginName);

        if (!refreshToken) {
            throw new Error(
                `No refresh token available for plugin "${pluginName}". ` +
                'Set the refresh token env var or re-authorize.',
            );
        }

        const params = new URLSearchParams();
        params.set('grant_type', 'refresh_token');
        params.set('refresh_token', refreshToken);

        const response = await axios.post(tokenUrl, params.toString(), {
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
            },
        });

        const data = response.data as {
            access_token: string;
            expires_in: number;
            refresh_token?: string;
        };

        const newRefreshToken = data.refresh_token ?? refreshToken;
        const safetyBufferMs = 60_000;

        this.tokens.set(pluginName, {
            accessToken: data.access_token,
            expiresAt: Date.now() + (data.expires_in * 1000) - safetyBufferMs,
            refreshToken: newRefreshToken,
        });

        // Persist the new refresh token
        if (data.refresh_token) {
            this.persistRefreshToken(pluginName, newRefreshToken);
        }

        logger.info({ plugin: pluginName }, 'OAuth2 authorization_code token refreshed');
    }

    private async doRefreshToken(pluginName: string, auth: PluginAuth): Promise<void> {
        this.tokens.delete(pluginName);
        await this.fetchOAuth2Token(pluginName, auth);
    }

    // ─── Refresh Token Persistence ───────────────────────────────────────

    private persistRefreshToken(pluginName: string, refreshToken: string): void {
        try {
            const credPath = path.join(this.pluginsDir, pluginName, '.credentials');
            fs.writeFileSync(credPath, JSON.stringify({ refreshToken }), 'utf-8');
            logger.debug({ plugin: pluginName }, 'Refresh token persisted');
        } catch (err) {
            logger.error({ plugin: pluginName, err }, 'Failed to persist refresh token');
        }
    }

    private loadPersistedRefreshToken(pluginName: string): string | null {
        try {
            const credPath = path.join(this.pluginsDir, pluginName, '.credentials');
            if (!fs.existsSync(credPath)) return null;
            const data = JSON.parse(fs.readFileSync(credPath, 'utf-8')) as { refreshToken: string };
            return data.refreshToken ?? null;
        } catch {
            return null;
        }
    }

    // ─── Helpers ─────────────────────────────────────────────────────────

    private resolveEnvVar(envVarName: string): string {
        const value = process.env[envVarName];
        if (!value) {
            throw new Error(`Environment variable "${envVarName}" is not set`);
        }
        return value;
    }
}

export default CredentialManager;
