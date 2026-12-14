/**
 * Roadmap gate.
 *
 * Fails the build when code changed but no planning document did, and lints the
 * roadmap + design docs for consistency. See docs/adr/0003-roadmap-gate.md.
 *
 * The pure parts (path classification, roadmap parsing, linting) are exported
 * and unit-tested; the git/filesystem shell lives in `main()`.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const STATUSES = ['proposed', 'accepted', 'in-progress', 'done', 'deferred'] as const;
export type RoadmapStatus = typeof STATUSES[number];

export interface RoadmapRow {
    id: string;
    feature: string;
    status: string;
    /** Resolved link target of the Design column, relative to the roadmap file, or null. */
    design: string | null;
}

// ─── Path classification ─────────────────────────────────────────────────────

const toPosix = (p: string): string => p.replace(/\\/g, '/');

/** Paths whose change means "code changed" and therefore needs a planning-doc change. */
export function isCodePath(file: string): boolean {
    const p = toPosix(file);
    return p.startsWith('src/') || p.startsWith('plugins/') || p.startsWith('scripts/') || p === 'package.json';
}

/** Paths that count as a planning-doc change. */
export function isPlanningPath(file: string): boolean {
    const p = toPosix(file);
    return p.startsWith('docs/roadmap/') || p.startsWith('docs/design/');
}

/** Whether a change set needs a planning-doc change it does not have. */
export function violatesGate(changed: string[]): boolean {
    return changed.some(isCodePath) && !changed.some(isPlanningPath);
}

// ─── Roadmap parsing ─────────────────────────────────────────────────────────

const ROW_RE = /^\|\s*(RE-\d+)\s*\|(.*)\|\s*$/;
const LINK_RE = /\[[^\]]*\]\(([^)]+)\)/;

/** Parses every `RE-###` table row out of ROADMAP.md. Header/separator rows are skipped. */
export function parseRoadmap(markdown: string): RoadmapRow[] {
    const rows: RoadmapRow[] = [];
    for (const line of markdown.split(/\r?\n/)) {
        const m = ROW_RE.exec(line);
        if (!m) continue;
        const cells = m[2]!.split('|').map((c) => c.trim());
        const [feature = '', status = '', design = ''] = cells;
        const link = LINK_RE.exec(design);
        rows.push({ id: m[1]!, feature, status, design: link ? link[1]! : null });
    }
    return rows;
}

/** Extracts the `Status:` header from a design doc (first 15 lines). */
export function parseDesignStatus(markdown: string): string | null {
    for (const line of markdown.split(/\r?\n/).slice(0, 15)) {
        const m = /^Status:\s*(\S+)\s*$/i.exec(line.trim());
        if (m) return m[1]!.toLowerCase();
    }
    return null;
}

export const TIMELINE_RE = /\b(Q[1-4]|20\d\d-\d\d|sprint)\b/i;

export interface DesignDoc {
    /** Path relative to docs/design, e.g. `0004-foo.md`. */
    file: string;
    markdown: string;
}

/**
 * Lints the roadmap against the design docs. Returns human-readable problems;
 * an empty array means clean.
 *
 * `designExists` resolves a design link (relative to the roadmap file).
 */
export function lintDocs(
    roadmapMarkdown: string,
    designs: DesignDoc[],
    designExists: (link: string) => boolean,
): string[] {
    const problems: string[] = [];
    const rows = parseRoadmap(roadmapMarkdown);

    const seen = new Set<string>();
    for (const row of rows) {
        if (seen.has(row.id)) problems.push(`${row.id}: duplicate roadmap ID`);
        seen.add(row.id);

        if (!(STATUSES as readonly string[]).includes(row.status)) {
            problems.push(`${row.id}: invalid status "${row.status}" (expected ${STATUSES.join(' | ')})`);
        }
        if (row.design && !designExists(row.design)) {
            problems.push(`${row.id}: design link "${row.design}" does not resolve`);
        }
    }

    // Design status must match every roadmap row that links to it.
    const rowsByDesign = new Map<string, RoadmapRow[]>();
    for (const row of rows) {
        if (!row.design) continue;
        const key = path.posix.basename(toPosix(row.design));
        rowsByDesign.set(key, [...(rowsByDesign.get(key) ?? []), row]);
    }
    for (const doc of designs) {
        if (doc.file.startsWith('0000-')) continue; // template
        const status = parseDesignStatus(doc.markdown);
        if (!status) {
            problems.push(`docs/design/${doc.file}: missing "Status:" header`);
            continue;
        }
        if (!(STATUSES as readonly string[]).includes(status)) {
            problems.push(`docs/design/${doc.file}: invalid Status "${status}"`);
            continue;
        }
        const linked = rowsByDesign.get(doc.file) ?? [];
        // A design doc is "done" only when every row is; otherwise it is as
        // advanced as its least-finished row would suggest — require equality
        // with the set of statuses only when all rows agree.
        const statuses = new Set(linked.map((r) => r.status));
        if (linked.length === 0) {
            problems.push(`docs/design/${doc.file}: no roadmap row links to this design`);
        } else if (statuses.size === 1 && !statuses.has(status)) {
            problems.push(
                `docs/design/${doc.file}: Status "${status}" does not match its roadmap row(s) "${[...statuses][0]}"`,
            );
        } else if (statuses.size > 1 && status === 'done') {
            problems.push(`docs/design/${doc.file}: Status "done" but roadmap rows are not all done`);
        }
    }

    const timeline = TIMELINE_RE.exec(roadmapMarkdown);
    if (timeline) problems.push(`ROADMAP.md: date-like timeline "${timeline[0]}" — the roadmap is capability-based, no dates`);

    return problems;
}

// ─── Shell ───────────────────────────────────────────────────────────────────

function git(args: string[], cwd: string): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function lines(out: string): string[] {
    return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

function changedFiles(cwd: string): string[] {
    const base = process.env['ROADMAP_BASE'] || 'main';
    const files = new Set<string>();

    try {
        const mergeBase = git(['merge-base', 'HEAD', base], cwd);
        for (const f of lines(git(['diff', '--name-only', mergeBase], cwd))) files.add(f);
    } catch {
        console.warn(`check:roadmap: cannot resolve base "${base}" — comparing against HEAD only`);
    }
    for (const f of lines(git(['diff', '--name-only', 'HEAD'], cwd))) files.add(f);
    for (const f of lines(git(['ls-files', '--others', '--exclude-standard'], cwd))) files.add(f);
    return [...files];
}

export function main(cwd = process.cwd()): number {
    const problems: string[] = [];

    // 1. Docs lint — always, even outside git.
    const roadmapPath = path.join(cwd, 'docs/roadmap/ROADMAP.md');
    if (!existsSync(roadmapPath)) {
        console.error('check:roadmap: docs/roadmap/ROADMAP.md is missing');
        return 1;
    }
    const designDir = path.join(cwd, 'docs/design');
    const designs: DesignDoc[] = readdirSync(designDir)
        .filter((f) => f.endsWith('.md'))
        .map((file) => ({ file, markdown: readFileSync(path.join(designDir, file), 'utf8') }));
    problems.push(...lintDocs(
        readFileSync(roadmapPath, 'utf8'),
        designs,
        (link) => existsSync(path.resolve(path.dirname(roadmapPath), link.split('#')[0]!)),
    ));

    // 2. Gate — only inside a git work tree.
    let inGit = false;
    try {
        inGit = git(['rev-parse', '--is-inside-work-tree'], cwd) === 'true';
    } catch { /* not a git checkout */ }

    if (!inGit) {
        console.warn('check:roadmap: not a git work tree — skipping the changed-files gate');
    } else if (violatesGate(changedFiles(cwd))) {
        problems.push(
            'Code changed (src/, plugins/, scripts/ or package.json) but nothing under docs/roadmap/ or docs/design/ did.\n'
            + '  Add or update a roadmap row / design doc — see the workflow in docs/roadmap/ROADMAP.md.',
        );
    }

    if (problems.length > 0) {
        console.error('check:roadmap FAILED:');
        for (const p of problems) console.error(`  - ${p}`);
        return 1;
    }
    console.log('check:roadmap: ok');
    return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exit(main());
}
