/**
 * File watcher for plugin hot-reloading.
 *
 * Watches the plugins/ directory for changes to plugin.yaml files.
 * Debounces rapid saves and triggers a reload via the engine.
 */

import { watch, type FSWatcher } from 'chokidar';
import logger from '../utils/logger.js';

export type ReloadCallback = () => Promise<void>;

export class PluginWatcher {
    private watcher: FSWatcher | null = null;
    private debounceTimer: ReturnType<typeof setTimeout> | null = null;
    private readonly debounceMs: number;
    private readonly pluginsDir: string;
    private onReload: ReloadCallback;

    constructor(pluginsDir: string, onReload: ReloadCallback, debounceMs = 300) {
        this.pluginsDir = pluginsDir;
        this.onReload = onReload;
        this.debounceMs = debounceMs;
    }

    /**
     * Start watching for plugin changes.
     */
    start(): void {
        if (this.watcher) return;

        this.watcher = watch('**/plugin.yaml', {
            cwd: this.pluginsDir,
            ignoreInitial: true,
            depth: 2,
        });

        this.watcher.on('add', (filePath) => {
            logger.info({ file: filePath }, 'Plugin file added');
            this.scheduleReload();
        });

        this.watcher.on('change', (filePath) => {
            logger.info({ file: filePath }, 'Plugin file changed');
            this.scheduleReload();
        });

        this.watcher.on('unlink', (filePath) => {
            logger.info({ file: filePath }, 'Plugin file removed');
            this.scheduleReload();
        });

        this.watcher.on('error', (err) => {
            logger.error({ err }, 'Plugin watcher error');
        });

        logger.info({ dir: this.pluginsDir }, 'Plugin watcher started');
    }

    /**
     * Stop watching.
     */
    async stop(): Promise<void> {
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = null;
        }

        if (this.watcher) {
            await this.watcher.close();
            this.watcher = null;
            logger.info('Plugin watcher stopped');
        }
    }

    private scheduleReload(): void {
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
        }

        this.debounceTimer = setTimeout(async () => {
            this.debounceTimer = null;
            logger.info('Plugin reload triggered by file change');
            try {
                await this.onReload();
            } catch (err) {
                logger.error({ err }, 'Plugin reload failed');
            }
        }, this.debounceMs);
    }
}

export default PluginWatcher;
