/**
 * Environment file store for the admin portal.
 *
 * Parses the engine's `.env` into structured variables (with a heuristic for
 * which values are secret and which config section they belong to) and can
 * write edits back. This is a local developer tool, so real values are
 * returned to the portal — the UI masks secrets by default.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

const ENV_PATH = path.resolve(process.cwd(), process.env['ADMIN_ENV_FILE'] || '.env');

export interface EnvVar {
    key: string;
    value: string;
    sensitive: boolean;
    section: string;
    doc?: string;
}

const SECRET_RE = /(KEY|TOKEN|SECRET|PASSWORD|PASS|URI|URL|DSN|CREDENTIAL)$|_(KEY|TOKEN|SECRET|PASSWORD)/i;

function sectionFor(key: string): string {
    if (/^MONGO|^REDIS|^DB_/i.test(key)) return 'Database';
    if (/^RABBIT|QUEUE|AMQP/i.test(key)) return 'Message Queue';
    if (/^AI_/i.test(key)) return 'AI Service';
    if (/API_KEY|CX|SEARCH|TMDB|GOOGLE|GOLLY|BING|YOUTUBE/i.test(key)) return 'Search Plugins';
    if (/^PORT$|^NODE_ENV$|^LOG_/i.test(key)) return 'Server';
    if (/ENGINE|CONCURRENT|CACHE|TIMEOUT/i.test(key)) return 'Engine';
    return 'General';
}

export async function readEnv(): Promise<EnvVar[]> {
    let raw = '';
    try {
        raw = await fs.readFile(ENV_PATH, 'utf8');
    } catch {
        return [];
    }
    const vars: EnvVar[] = [];
    let pendingDoc = '';
    for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) {
            pendingDoc = '';
            continue;
        }
        if (trimmed.startsWith('#')) {
            // treat a comment line immediately above a var as its doc
            pendingDoc = trimmed.replace(/^#+\s*/, '');
            continue;
        }
        const eq = line.indexOf('=');
        if (eq === -1) continue;
        const key = line.slice(0, eq).trim();
        // strip inline comments only when the value is unquoted
        let value = line.slice(eq + 1).trim();
        const hashIdx = value.indexOf(' #');
        if (hashIdx !== -1 && !/^["']/.test(value)) value = value.slice(0, hashIdx).trim();
        vars.push({
            key,
            value,
            sensitive: SECRET_RE.test(key),
            section: sectionFor(key),
            ...(pendingDoc ? { doc: pendingDoc } : {}),
        });
        pendingDoc = '';
    }
    return vars;
}

/** Overwrite `.env` with the given variables (KEY=VALUE lines, grouped by section). */
export async function writeEnv(vars: EnvVar[]): Promise<EnvVar[]> {
    const bySection = new Map<string, EnvVar[]>();
    for (const v of vars) {
        const s = v.section || sectionFor(v.key);
        if (!bySection.has(s)) bySection.set(s, []);
        bySection.get(s)!.push(v);
    }
    const blocks: string[] = [];
    for (const [section, list] of bySection) {
        blocks.push(`# ${section}`);
        for (const v of list) blocks.push(`${v.key}=${v.value}`);
        blocks.push('');
    }
    await fs.writeFile(ENV_PATH, blocks.join('\n'), 'utf8');
    return readEnv();
}

export function envPath(): string {
    return ENV_PATH;
}
