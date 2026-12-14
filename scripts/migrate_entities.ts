/**
 * Migrates the legacy `reevitems` collection into `entities`.
 *
 * `reevitems` stored one document per *sighting*: a Google page whose `<title>`
 * changed hashed to a different `id` and landed as a second document. This
 * script resolves the identity of each legacy record and folds the duplicates
 * together, so what comes out the other side is a collection of entities.
 *
 * Per document it resolves the four core entity fields from the persisted
 * `itemInfo`, runs the **deterministic normalizer only** — a backfill must not
 * make thousands of AI calls — and computes the identity keys. First sighting
 * inserts; every later one merges names into `aliases` and touches nothing else.
 *
 * `reevitems` is left completely untouched and read-only. Rollback is pointing
 * reads back at it, not restoring a backup.
 *
 * Idempotent: a second run matches on `identityKeys` and merges rather than
 * duplicating, so `--commit` twice writes zero new entities.
 *
 * Usage:
 *   npx tsx scripts/migrate_entities.ts                  # dry run (default)
 *   npx tsx scripts/migrate_entities.ts --commit
 *   npx tsx scripts/migrate_entities.ts --commit --limit=1000
 *   npx tsx scripts/migrate_entities.ts --commit --since=2024-01-01
 *
 * (The plan names this file `.mjs`; it is `.ts` run through tsx so it can import
 * `entity/identity`, `entity/normalize_name` and `entity_repository` directly
 * rather than duplicating them — and it matches `scripts/backfill_quality.ts`.)
 */

import 'dotenv/config';
import mongoose from 'mongoose';
import { config } from '../src/commons/config.js';
import EntitySchema from '../src/commons/schemas/entity_schema.js';
import { ENTITY_MODEL } from '../src/commons/constants.js';
import { normalizeName } from '../src/commons/entity/normalize_name.js';
import { resolveIdentityKeys } from '../src/commons/entity/identity.js';
import { persistBatch, type EntityDoc } from '../src/commons/entity/entity_repository.js';
import { normaliseKey } from '../src/commons/quality/consensus.js';

const LEGACY_COLLECTION = 'reevitems';

interface LegacyDoc extends Record<string, unknown> {
    _id: mongoose.Types.ObjectId;
    id: string;
    category?: string;
    sourceName?: string;
    searchPhrase?: string;
    name?: string;
    itemInfo?: Record<string, unknown>;
    canonicalName?: string | null;
    aliases?: string[];
}

const args = process.argv.slice(2);
const commit = args.includes('--commit');
const dryRun = !commit;
const limit = Number(args.find((a) => a.startsWith('--limit='))?.split('=')[1] ?? 0);
const since = args.find((a) => a.startsWith('--since='))?.split('=')[1];
const batchSize = Number(args.find((a) => a.startsWith('--batch='))?.split('=')[1] ?? 500);

/** Conventional aliases per core field — mirrors `core_fields_stage`'s ladder. */
const FIELD_ALIASES: Record<'description' | 'imageUrl' | 'url', string[]> = {
    description: ['description', 'overview', 'snippet', 'summary', 'abstract', 'excerpt'],
    imageUrl: ['image_url', 'imageUrl', 'poster_path', 'thumbnail_url', 'image', 'profile_path'],
    url: ['url', 'link', 'product_url', 'productUrl', 'permalink', 'display_url'],
};

function cleanStr(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const t = value.trim();
    return t.length > 0 ? t : undefined;
}

/** Resolves one core field from a persisted document. */
function coreField(doc: LegacyDoc, field: 'description' | 'imageUrl' | 'url'): string | undefined {
    const existing = cleanStr(doc[field]);
    if (existing) return existing;
    const itemInfo = doc.itemInfo ?? {};
    for (const alias of FIELD_ALIASES[field]) {
        const v = cleanStr(itemInfo[alias]);
        if (v) return v;
    }
    return undefined;
}

function displayName(doc: LegacyDoc): string | undefined {
    const itemInfo = doc.itemInfo ?? {};
    return (
        cleanStr(doc.name)
        ?? cleanStr(itemInfo['name'])
        ?? cleanStr(itemInfo['title'])
        ?? cleanStr(itemInfo['full_name'])
    );
}

/** Turns one legacy document into the entity shape `persistBatch` expects. */
function toEntityDoc(doc: LegacyDoc): { entity: EntityDoc; hasName: boolean } {
    const url = coreField(doc, 'url');
    const raw = displayName(doc);

    // Deterministic only — a backfill must not make an AI call per document.
    const host = url ?? cleanStr((doc.itemInfo ?? {})['displayLink']);
    const normalized = raw ? normalizeName(raw, host !== undefined ? { host } : {}) : null;

    const canonicalName = normalized?.canonicalName ?? null;
    const canonicalKey = canonicalName ? normaliseKey(canonicalName) : undefined;

    const aliases = [...new Set([
        ...(doc.aliases ?? []),
        ...(raw && raw !== canonicalName ? [raw] : []),
        ...(doc.canonicalName && doc.canonicalName !== canonicalName ? [doc.canonicalName] : []),
    ].filter((a): a is string => typeof a === 'string' && a.trim().length > 0))];

    // Everything not named here is carried over verbatim: quality, review,
    // trustScore, trustTier, itemInfo, fetchedAt all keep their stored values.
    const { _id: _drop, ...rest } = doc;
    void _drop;

    const entity: EntityDoc = {
        ...(rest as Record<string, unknown>),
        id: doc.id,
        name: raw,
        description: coreField(doc, 'description'),
        imageUrl: coreField(doc, 'imageUrl'),
        url,
        canonicalName,
        canonicalKey,
        canonicalNameConfidence: normalized?.confidence,
        aliases,
        searchPhraseKey: normaliseKey(doc.searchPhrase ?? ''),
        identityKeys: resolveIdentityKeys({
            itemInfo: doc.itemInfo,
            url,
            category: doc.category,
            canonicalKey,
            sourceName: doc.sourceName,
        }),
    };

    return { entity, hasName: !!raw };
}

async function main(): Promise<void> {
    await mongoose.connect(config.MONGODB_URI, { maxPoolSize: 5 });

    const model = mongoose.models[ENTITY_MODEL]
        ?? mongoose.model(ENTITY_MODEL, EntitySchema);

    const legacy = mongoose.connection.collection(LEGACY_COLLECTION);

    const filter: Record<string, unknown> = {};
    if (since) {
        const date = new Date(since);
        if (Number.isNaN(date.getTime())) throw new Error(`--since is not a date: ${since}`);
        filter['fetchedAt'] = { $gte: date };
    }

    const total = await legacy.countDocuments(filter);
    if (total === 0) {
        console.log(`Nothing to migrate from "${LEGACY_COLLECTION}".`);
        await mongoose.disconnect();
        return;
    }

    console.log(
        `${dryRun ? 'DRY RUN' : 'COMMIT'} — migrating ${limit > 0 ? Math.min(limit, total) : total}`
        + ` of ${total} document(s) from "${LEGACY_COLLECTION}" to "${ENTITY_MODEL}".`,
    );

    if (!dryRun) {
        // Build the indexes up front so the per-batch identity lookup is served
        // by `{identityKeys: 1}` from the very first batch rather than
        // collection-scanning its way through the migration.
        await model.createIndexes();
    }

    let read = 0;
    let inserted = 0;
    let merged = 0;
    let unnamed = 0;
    let batch: EntityDoc[] = [];

    const flush = async (): Promise<void> => {
        if (batch.length === 0) return;
        if (dryRun) {
            // Fold within the batch only — a dry run must not read or write.
            const keys = new Set<string>();
            for (const doc of batch) {
                const own = doc.identityKeys ?? [];
                if (own.length > 0 && own.some((k) => keys.has(k))) merged++;
                else inserted++;
                for (const k of own) keys.add(k);
            }
        } else {
            const res = await persistBatch(model as never, batch);
            inserted += res.inserted;
            merged += res.matched;
        }
        batch = [];
    };

    const cursor = legacy.find(filter).batchSize(batchSize);

    for await (const raw of cursor) {
        if (limit > 0 && read >= limit) break;
        read++;

        const { entity, hasName } = toEntityDoc(raw as unknown as LegacyDoc);
        if (!hasName) unnamed++;

        batch.push(entity);
        if (batch.length >= batchSize) await flush();
    }
    await flush();

    const collapse = read > 0 ? ((read - inserted) / read) * 100 : 0;

    console.log([
        '',
        `  documents read      ${read}`,
        `  entities written    ${inserted}`,
        `  re-sightings merged ${merged}`,
        `  collapse ratio      ${collapse.toFixed(1)}%`,
        `  no resolvable name  ${unnamed}${unnamed > 0 ? '   ← review these' : ''}`,
        '',
        dryRun
            ? 'Dry run — nothing was written. Re-run with --commit to apply.'
            : `Migration complete. "${LEGACY_COLLECTION}" was not modified.`,
    ].join('\n'));

    await mongoose.disconnect();
}

main().catch(async (err) => {
    console.error('Migration failed:', err);
    await mongoose.disconnect().catch(() => { /* already down */ });
    process.exit(1);
});
