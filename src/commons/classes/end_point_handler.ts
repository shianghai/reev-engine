import EventEmitter from 'events';
import { retryWithBackoff } from '../utils/axios_utils.js';
import logger from '../utils/logger.js';
import type ApiWrapper from './api_wrapper.js';

/**
 * EventEmitter that drives paginated API endpoint calls.
 * Accepts a typed ApiWrapper instead of string-based method dispatch.
 *
 * Emits: 'data' (response), 'done' (finished), 'saved' (next page).
 *
 * An optional `isAborted` callback is checked between pages.
 * When it returns `true`, pagination stops and 'done' is emitted.
 */
export default class EndPointHandler extends EventEmitter {
    private wrapper: ApiWrapper;
    private endpointName: string;
    private isAborted: (() => boolean) | undefined;

    constructor(
        wrapper: ApiWrapper,
        endpointName: string,
        responseListener?: (response: unknown) => void | Promise<void>,
        doneListener?: () => void,
        isAborted?: () => boolean,
    ) {
        super();

        this.wrapper = wrapper;
        this.endpointName = endpointName;
        this.isAborted = isAborted;

        const savedListener = (nextPage: number, totalPages: number): void => {
            if (this.isAborted?.()) {
                this.emit('done');
                return;
            }
            void this.handleRequestMethod(nextPage, totalPages);
        };

        if (responseListener) this.addListener('data', responseListener);
        if (doneListener) this.addListener('done', doneListener);
        this.addListener('saved', savedListener);
    }

    async handleRequestMethod(pageNumber: number, totalPages: number): Promise<void> {
        if (this.isAborted?.()) {
            this.emit('done');
            return;
        }

        if (pageNumber > totalPages) {
            this.emit('done');
            return;
        }

        try {
            const response = await this.wrapper.search(this.endpointName, pageNumber) as { status: number; data: unknown };

            if (response.status === 200) {
                await this.responseEmitter(response.data);
            } else if (response.status === 404) {
                throw response.data;
            } else if ([408, 429, 500, 502, 503].includes(response.status)) {
                try {
                    logger.warn({ status: response.status }, 'Retryable status, backing off for endpoint: ' + this.endpointName);
                    const retryResponse = await retryWithBackoff(
                        () => this.wrapper.search(this.endpointName, pageNumber) as Promise<{ status: number; data: unknown }>,
                    );
                    if (retryResponse.data) {
                        await this.responseEmitter(retryResponse.data);
                    }
                } catch (error) {
                    logger.error({ err: error }, 'Error after retries exhausted for endpoint: ' + this.endpointName);
                }
            } else {
                throw response.data;
            }
        } catch (error: unknown) {
            const axiosErr = error as { request?: unknown; response?: { data: unknown }; code?: string };

            if (axiosErr.response) {
                this.wrapper.handleError(axiosErr.response.data);
            } else if (axiosErr.request) {
                logger.error({ code: axiosErr.code }, 'Request error (no response) for endpoint: ' + this.endpointName);
            } else {
                logger.error({ err: error }, 'Unexpected error in handleRequestMethod for endpoint: ' + this.endpointName);
            }

            this.emit('done');
        }
    }

    private async responseEmitter(response: unknown): Promise<void> {
        const listeners = this.listeners('data') as Array<(response: unknown) => void | Promise<void>>;
        for (const listener of listeners) {
            try {
                await listener(response);
            } catch (error) {
                logger.error({ err: error }, 'Error in data listener for endpoint: ' + this.endpointName);
            }
        }
    }
}
