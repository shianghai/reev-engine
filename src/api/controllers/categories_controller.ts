/**
 * Categories controller — exposes the taxonomy of everything this service can
 * classify: each category, the domain it groups under, and the subcategories
 * recognised beneath it.
 *
 * Everything here is read off the schema registry, which is the single source
 * of truth: a category exists because a schema is registered for it, and its
 * label, domain and subcategories live on that same registry entry. Schemas a
 * plugin registers at runtime therefore appear without any extra bookkeeping.
 *
 * Served both publicly (`GET /api/categories`) for API consumers deciding what
 * they can query, and under the admin router (`GET /api/admin/categories`) for
 * the portal's endpoint editor, which uses it to populate the category and
 * subcategory pickers.
 */
import type { Request, Response } from 'express';
import {
    CATEGORY_DOMAINS,
    listAllSubcategories,
    listCategories,
    listDomains,
    type CategoryInfo,
} from '../../commons/schemas/schema_registry.js';
import { INFERENCED_CATEGORY } from '../../commons/plugins/manifest_validator.js';

/**
 * The `inferenced` sentinel: not a schema, but a valid endpoint `category`
 * meaning "let the AI classify each item at runtime". Subcategories are then
 * derived per item by the extract-type stage, so it contributes none.
 */
const INFERENCED_INFO: CategoryInfo = {
    key: INFERENCED_CATEGORY,
    label: 'Inferenced (AI-classified)',
    domain: 'special',
    domainLabel: CATEGORY_DOMAINS.special,
    description: 'The AI classifies each item into a registry category and derives its subcategory at runtime',
    dynamic: false,
    subcategories: [],
};

/**
 * GET /api/categories?inferenced=true
 *
 * `inferenced=true` appends the `inferenced` pseudo-category — a valid value
 * for an endpoint's `category` meaning "AI classifies at runtime". It is off by
 * default so plain consumers only see real categories.
 */
export function listCategoriesHandler(req: Request, res: Response): void {
    const includeInferenced = String(req.query['inferenced'] ?? '').toLowerCase() === 'true';
    const categories = listCategories();
    if (includeInferenced) categories.push(INFERENCED_INFO);

    res.json({
        count: categories.length,
        domains: listDomains(),
        categories,
        // The flat union of every subcategory. Categories and subcategories are
        // independent vocabularies — a caller may pair any of one with any of
        // the other — so this is served alongside the per-category lists rather
        // than derived from them.
        subcategories: listAllSubcategories(),
    });
}
