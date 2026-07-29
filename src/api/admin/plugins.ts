/**
 * Plugin store for the admin portal.
 *
 * Reads and writes the YAML-based plugin manifests that live under PLUGINS_DIR
 * (one folder per plugin, each containing a `plugin.yaml` and optional
 * `<transformer>.mjs` files). Presents them in the shape the portal expects
 * (manifest fields + an inlined `transformerCode` string).
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

const PLUGINS_DIR = path.resolve(process.cwd(), process.env['PLUGINS_DIR'] || './plugins');

export interface PortalPlugin {
    name: string;
    displayName: string;
    version: string;
    enabled: boolean;
    auth: Record<string, unknown>;
    behavior: Record<string, unknown>;
    baseUrl: string;
    trustScore: { source: number; tier: string; [k: string]: unknown };
    idProps: string[];
    persist: boolean;
    endpoints: Array<Record<string, unknown>>;
    schemas: Array<Record<string, unknown>>;
    transformerCode: string;
    [k: string]: unknown;
}

/** The transformer name referenced by an endpoint, ignoring the built-in mapper. */
function transformerNameOf(manifest: Record<string, unknown>): string | null {
    const eps = (manifest['endpoints'] as Array<Record<string, unknown>>) || [];
    for (const ep of eps) {
        const t = ep['transformer'];
        if (typeof t === 'string' && t && t !== 'schemaMapper') return t;
    }
    return null;
}

async function readTransformerCode(dir: string, manifest: Record<string, unknown>): Promise<string> {
    const name = transformerNameOf(manifest);
    if (!name) return '';
    const file = path.join(dir, `${name}.mjs`);
    try {
        return await fs.readFile(file, 'utf8');
    } catch {
        return '';
    }
}

function normalize(manifest: Record<string, unknown>, transformerCode: string): PortalPlugin {
    return {
        name: String(manifest['name'] ?? ''),
        displayName: String(manifest['displayName'] ?? manifest['name'] ?? ''),
        version: String(manifest['version'] ?? '1.0.0'),
        enabled: manifest['enabled'] !== false,
        auth: (manifest['auth'] as Record<string, unknown>) ?? { type: 'none' },
        behavior: (manifest['behavior'] as Record<string, unknown>) ?? { type: 'standard' },
        baseUrl: String(manifest['baseUrl'] ?? ''),
        trustScore: (manifest['trustScore'] as PortalPlugin['trustScore']) ?? { source: 5, tier: 'free_structured' },
        idProps: (manifest['idProps'] as string[]) ?? [],
        persist: manifest['persist'] !== false,
        endpoints: (manifest['endpoints'] as Array<Record<string, unknown>>) ?? [],
        schemas: (manifest['schemas'] as Array<Record<string, unknown>>) ?? [],
        transformerCode,
        // keep any extra manifest keys (lookups, etc.) so round-trips don't drop data
        ...Object.fromEntries(
            Object.entries(manifest).filter(
                ([k]) =>
                    ![
                        'name', 'displayName', 'version', 'enabled', 'auth', 'behavior',
                        'baseUrl', 'trustScore', 'idProps', 'persist', 'endpoints', 'schemas',
                    ].includes(k),
            ),
        ),
    };
}

async function listDirs(): Promise<string[]> {
    try {
        const entries = await fs.readdir(PLUGINS_DIR, { withFileTypes: true });
        return entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
        return [];
    }
}

export async function listPlugins(): Promise<PortalPlugin[]> {
    const dirs = await listDirs();
    const out: PortalPlugin[] = [];
    for (const d of dirs) {
        const manifestPath = path.join(PLUGINS_DIR, d, 'plugin.yaml');
        try {
            const raw = await fs.readFile(manifestPath, 'utf8');
            const manifest = (YAML.parse(raw) as Record<string, unknown>) || {};
            const transformerCode = await readTransformerCode(path.join(PLUGINS_DIR, d), manifest);
            out.push(normalize(manifest, transformerCode));
        } catch {
            // skip folders without a valid manifest
        }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
}

export async function getPlugin(name: string): Promise<PortalPlugin | null> {
    const all = await listPlugins();
    return all.find((p) => p.name === name) ?? null;
}

/** Serialize a portal plugin back to disk: plugin.yaml (+ transformer .mjs). */
export async function savePlugin(name: string, plugin: PortalPlugin): Promise<PortalPlugin> {
    const dir = path.join(PLUGINS_DIR, name);
    await fs.mkdir(dir, { recursive: true });

    const manifest: Record<string, unknown> = { ...plugin };
    const transformerCode = String((manifest['transformerCode'] as string) ?? '');
    delete manifest['transformerCode'];

    const yamlText = YAML.stringify(manifest, { lineWidth: 120 });
    await fs.writeFile(path.join(dir, 'plugin.yaml'), yamlText, 'utf8');

    const transformerName = transformerNameOf(manifest);
    if (transformerName && transformerCode.trim()) {
        await fs.writeFile(path.join(dir, `${transformerName}.mjs`), transformerCode, 'utf8');
    }
    return (await getPlugin(name)) ?? plugin;
}

export async function createPlugin(plugin: PortalPlugin): Promise<PortalPlugin> {
    if (!plugin.name) throw Object.assign(new Error('Plugin name is required'), { status: 400 });
    const dir = path.join(PLUGINS_DIR, plugin.name);
    try {
        await fs.access(dir);
        throw Object.assign(new Error(`Plugin "${plugin.name}" already exists`), { status: 409 });
    } catch (err) {
        if ((err as { status?: number }).status === 409) throw err;
    }
    return savePlugin(plugin.name, plugin);
}

export async function deletePlugin(name: string): Promise<void> {
    const dir = path.join(PLUGINS_DIR, name);
    await fs.rm(dir, { recursive: true, force: true });
}

export function pluginsDir(): string {
    return PLUGINS_DIR;
}
