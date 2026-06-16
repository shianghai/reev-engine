/**
 * Placeholder resolution for plugin manifests.
 *
 * Supports `${{env.VAR_NAME}}` placeholders anywhere in the manifest (params,
 * paths, headers, lookup config, etc.). At load time, every string in the
 * manifest is scanned and any `${{env.X}}` token is replaced with
 * `process.env.X`. Unrecognised placeholder namespaces (e.g. `${{auth}}`) are
 * left untouched so they can be substituted later at request time.
 */

/** Matches `${{ env.VAR_NAME }}` with flexible whitespace. */
const ENV_PLACEHOLDER_RE = /\$\{\{\s*env\.([A-Z0-9_]+)\s*\}\}/gi;

/**
 * Walk an arbitrary JSON-like value and resolve every `${{env.X}}` placeholder
 * in its strings against `process.env`. Returns a new value — input is not
 * mutated. Missing env vars are replaced with an empty string; collect the
 * names via {@link collectReferencedEnvVars} beforehand if you want to fail
 * fast.
 */
export function resolvePlaceholders<T>(value: T, env: NodeJS.ProcessEnv = process.env): T {
    return walk(value, env) as T;
}

/**
 * Return the set of env var names referenced via `${{env.X}}` placeholders
 * anywhere in the given value.
 */
export function collectReferencedEnvVars(value: unknown): string[] {
    const names = new Set<string>();
    collect(value, names);
    return [...names];
}

// ─── Internals ──────────────────────────────────────────────────────────────

function walk(value: unknown, env: NodeJS.ProcessEnv): unknown {
    if (typeof value === 'string') return resolveString(value, env);
    if (Array.isArray(value)) return value.map((v) => walk(v, env));
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            out[k] = walk(v, env);
        }
        return out;
    }
    return value;
}

function resolveString(input: string, env: NodeJS.ProcessEnv): string {
    return input.replace(ENV_PLACEHOLDER_RE, (_match, name: string) => env[name] ?? '');
}

function collect(value: unknown, into: Set<string>): void {
    if (typeof value === 'string') {
        for (const match of value.matchAll(ENV_PLACEHOLDER_RE)) {
            if (match[1]) into.add(match[1]);
        }
        return;
    }
    if (Array.isArray(value)) {
        for (const v of value) collect(v, into);
        return;
    }
    if (value && typeof value === 'object') {
        for (const v of Object.values(value as Record<string, unknown>)) collect(v, into);
    }
}
