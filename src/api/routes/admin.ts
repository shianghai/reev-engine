import { Router } from 'express';
import {
    statusHandler,
    listItemsHandler,
    getItemHandler,
    deleteItemHandler,
    bulkDeleteItemsHandler,
    createItemHandler,
    listPluginsHandler,
    getPluginHandler,
    createPluginHandler,
    updatePluginHandler,
    deletePluginHandler,
    getEnvHandler,
    updateEnvHandler,
    validatePluginHandler,
    singleSearchHandler,
    bulkSearchHandler,
} from '../controllers/admin_controller.js';
import { listCategoriesHandler } from '../controllers/categories_controller.js';

const router = Router();

// Permissive CORS — the portal (Vite dev server) proxies to these routes, but
// direct cross-origin calls should also work. Scoped to the admin router only.
router.use((_req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type');
    next();
});
router.options(/.*/, (_req, res) => res.sendStatus(204));

// ─── Health / status ─────────────────────────────────────────────────────────
router.get('/status', statusHandler);

// ─── Categories ──────────────────────────────────────────────────────────────
// Same handler as the public /api/categories; the portal's endpoint editor
// reads it (with ?inferenced=true) to populate its category/subcategory pickers.
router.get('/categories', listCategoriesHandler);

// ─── Items ───────────────────────────────────────────────────────────────────
router.get('/items', listItemsHandler);
router.get('/items/:id', getItemHandler);
router.delete('/items/:id', deleteItemHandler);
router.post('/items/bulk-delete', bulkDeleteItemsHandler);
router.post('/items', createItemHandler);

// ─── Plugins ─────────────────────────────────────────────────────────────────
router.get('/plugins', listPluginsHandler);
// Static path before the `:name` param routes so it can't be shadowed.
router.post('/plugins/validate', validatePluginHandler);
router.get('/plugins/:name', getPluginHandler);
router.post('/plugins', createPluginHandler);
router.put('/plugins/:name', updatePluginHandler);
router.delete('/plugins/:name', deletePluginHandler);

// ─── Environment ─────────────────────────────────────────────────────────────
router.get('/env', getEnvHandler);
router.put('/env', updateEnvHandler);

// ─── Search ──────────────────────────────────────────────────────────────────
router.post('/search', singleSearchHandler);
router.post('/search/bulk', bulkSearchHandler);

export default router;
