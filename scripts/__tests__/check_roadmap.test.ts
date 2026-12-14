import { describe, it, expect } from 'vitest';
import {
    isCodePath,
    isPlanningPath,
    violatesGate,
    parseRoadmap,
    parseDesignStatus,
    lintDocs,
} from '../check_roadmap.js';

const ROADMAP = `
# Roadmap
| ID | Feature | Status | Design | Notes |
|----|---------|--------|--------|-------|
| RE-001 | Plugins | done | [0001](../design/0001-a.md) | |
| RE-002 | Gated search | in-progress | [0002](../design/0002-b.md) | |
`;

const exists = (): boolean => true;

describe('path classification', () => {
    it('treats src, plugins, scripts and package.json as code', () => {
        expect(isCodePath('src/api/server.ts')).toBe(true);
        expect(isCodePath('plugins/tmdb/plugin.yaml')).toBe(true);
        expect(isCodePath(String.raw`scripts\check_roadmap.ts`)).toBe(true);
        expect(isCodePath('package.json')).toBe(true);
        expect(isCodePath('README.md')).toBe(false);
    });

    it('treats docs/roadmap and docs/design as planning docs', () => {
        expect(isPlanningPath('docs/roadmap/ROADMAP.md')).toBe(true);
        expect(isPlanningPath('docs/design/0004-x.md')).toBe(true);
        expect(isPlanningPath('docs/adr/0001-x.md')).toBe(false);
    });

    it('fails only when code changed without a planning doc', () => {
        expect(violatesGate(['src/a.ts'])).toBe(true);
        expect(violatesGate(['src/a.ts', 'docs/roadmap/ROADMAP.md'])).toBe(false);
        expect(violatesGate(['README.md'])).toBe(false);
        expect(violatesGate([])).toBe(false);
    });
});

describe('parseRoadmap', () => {
    it('parses rows and skips header and separator', () => {
        const rows = parseRoadmap(ROADMAP);
        expect(rows.map((r) => r.id)).toEqual(['RE-001', 'RE-002']);
        expect(rows[1]).toMatchObject({ status: 'in-progress', design: '../design/0002-b.md' });
    });
});

describe('parseDesignStatus', () => {
    it('reads the Status header', () => {
        expect(parseDesignStatus('Status: In-Progress\n\n# T')).toBe('in-progress');
        expect(parseDesignStatus('# T\nno status')).toBeNull();
    });
});

describe('lintDocs', () => {
    const designs = [
        { file: '0001-a.md', markdown: 'Status: done\n' },
        { file: '0002-b.md', markdown: 'Status: in-progress\n' },
    ];

    it('passes a consistent set', () => {
        expect(lintDocs(ROADMAP, designs, exists)).toEqual([]);
    });

    it('flags duplicate IDs, bad statuses and dead links', () => {
        const bad = `| RE-001 | A | done | [x](../design/0001-a.md) | |
| RE-001 | B | wip | [x](../design/missing.md) | |`;
        const problems = lintDocs(bad, designs, (l) => !l.includes('missing'));
        expect(problems.join('\n')).toMatch(/duplicate/);
        expect(problems.join('\n')).toMatch(/invalid status "wip"/);
        expect(problems.join('\n')).toMatch(/does not resolve/);
    });

    it('flags a design status that disagrees with its row', () => {
        const problems = lintDocs(ROADMAP, [
            { file: '0001-a.md', markdown: 'Status: proposed\n' },
            designs[1]!,
        ], exists);
        expect(problems.join('\n')).toMatch(/0001-a.md.*does not match/);
    });

    it('flags a design with no Status header or no roadmap row', () => {
        const problems = lintDocs(ROADMAP, [...designs, { file: '0009-z.md', markdown: '# no status' }], exists);
        expect(problems.join('\n')).toMatch(/0009-z.md.*missing "Status:"/);
    });

    it('rejects date-like timelines', () => {
        const problems = lintDocs(`${ROADMAP}\nShip in Q3.`, designs, exists);
        expect(problems.join('\n')).toMatch(/timeline "Q3"/);
    });
});
