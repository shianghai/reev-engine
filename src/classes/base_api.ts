import axios, { type AxiosInstance, type AxiosResponse } from 'axios';

/**
 * Base class for all API wrappers.
 * Provides a configured axios instance and a generic request method.
 */
export default class BaseApi {
    protected readonly client: AxiosInstance;

    constructor(baseURL: string, headers: Record<string, string> = {}) {
        this.client = axios.create({ baseURL, headers });
    }

    async makeRequest(url: string, method = 'GET', data: unknown = null): Promise<AxiosResponse> {
        return this.client.request({ url, method, data });
    }
}
