import path from 'node:path';
import { watch, type FSWatcher } from 'chokidar';
import logger from '../utils/logger.js';

export type ReloadCallback = () => Promise<void>;

export class FileWatcher {
    private watcher: FSWatcher | null = null;
    private debounceTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(
        private readonly watchDir: string,
        private readonly fileName: string,
        private readonly onReload: ReloadCallback,
        private readonly debounceMs = 300
    ) {}

    start(): void {
        if (this.watcher) return;

        this.watcher = watch(this.watchDir, {
            ignoreInitial: true,
            depth: 2,
        });

        const onFileEvent =
            (event: string) =>
            (filePath: string): void => {
                if (path.basename(filePath) !== this.fileName) {
                    return;
                }

                logger.info(
                    {
                        file: filePath,
                        event,
                    },
                    'Watched file changed'
                );

                this.scheduleReload();
            };

        this.watcher.on('add', onFileEvent('add'));
        this.watcher.on('change', onFileEvent('change'));
        this.watcher.on('unlink', onFileEvent('unlink'));

        this.watcher.on('error', (err) => {
            logger.error({ err }, 'File watcher error');
        });

        logger.info(
            {
                dir: this.watchDir,
                fileName: this.fileName,
            },
            'File watcher started'
        );
    }

    async stop(): Promise<void> {
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = null;
        }

        if (this.watcher) {
            await this.watcher.close();
            this.watcher = null;
            logger.info('File watcher stopped');
        }
    }

    private scheduleReload(): void {
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
        }

        this.debounceTimer = setTimeout(async () => {
            this.debounceTimer = null;

            logger.info('Reload triggered by file change');

            try {
                await this.onReload();
            } catch (err) {
                logger.error({ err }, 'Reload failed');
            }
        }, this.debounceMs);
    }
}

export default FileWatcher;