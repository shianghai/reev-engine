import type { PluginEndpoint, PluginManifest } from '../commons/plugins/types.js';
import type { RefreshStrategy } from './types.js';

/**
 * The strategies that apply to an entity, in the order they are tried.
 * `search` is always last, so the chain is never empty.
 */
export function strategyChain(
    entity: { url?: unknown },
    manifest: Pick<PluginManifest, 'behavior'> | undefined,
    endpoint: Pick<PluginEndpoint, 'detail'> | undefined,
): RefreshStrategy[] {
    const chain: RefreshStrategy[] = [];
    if (endpoint?.detail) chain.push('detail');
    if (manifest?.behavior?.type === 'ai_enriched' && typeof entity.url === 'string' && entity.url) {
        chain.push('recrawl');
    }
    chain.push('search');
    return chain;
}

/** The first applicable strategy. */
export function resolveStrategy(
    entity: { url?: unknown },
    manifest: Pick<PluginManifest, 'behavior'> | undefined,
    endpoint: Pick<PluginEndpoint, 'detail'> | undefined,
): RefreshStrategy {
    return strategyChain(entity, manifest, endpoint)[0]!;
}
