import { TelephortApiError } from './errors.js';
export class HttpClient {
    accessToken;
    teamId;
    baseUrl;
    timeoutMs;
    fetchImpl;
    constructor(options) {
        this.baseUrl = options.baseUrl.replace(/\/+$/, '');
        this.accessToken = options.accessToken;
        this.teamId = options.teamId;
        this.timeoutMs = options.timeoutMs ?? 30_000;
        this.fetchImpl = options.fetch ?? globalThis.fetch;
        if (!this.fetchImpl) {
            throw new Error('fetch is not available. Pass a fetch implementation in TelephortSdkOptions.');
        }
    }
    setAccessToken(accessToken) {
        this.accessToken = accessToken;
    }
    setTeamId(teamId) {
        this.teamId = teamId;
    }
    async request(path, options = {}) {
        const url = this.buildUrl(path, options.params);
        const method = options.method ?? 'GET';
        const headers = this.buildHeaders(options);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? this.timeoutMs);
        try {
            const response = await this.fetchImpl(url, {
                method,
                headers,
                body: options.body === undefined ? undefined : JSON.stringify(options.body),
                signal: controller.signal,
            });
            const text = await response.text();
            const data = text ? this.parseJson(text) : undefined;
            if (!response.ok) {
                const message = data && typeof data === 'object' && 'message' in data && typeof data.message === 'string'
                    ? data.message
                    : response.statusText || `HTTP ${response.status}`;
                throw new TelephortApiError(message, response.status, data);
            }
            return data;
        }
        catch (error) {
            if (error instanceof TelephortApiError) {
                throw error;
            }
            if (error instanceof Error && error.name === 'AbortError') {
                throw new TelephortApiError('Request timeout', 408);
            }
            throw error;
        }
        finally {
            clearTimeout(timeout);
        }
    }
    buildHeaders(options) {
        const headers = {
            Accept: 'application/json',
            ...Object.fromEntries(Object.entries(options.headers ?? {}).filter((entry) => entry[1] !== undefined)),
        };
        if (options.body !== undefined && !headers['Content-Type']) {
            headers['Content-Type'] = 'application/json';
        }
        const token = options.accessToken ?? this.accessToken;
        if (options.requiresAuth !== false && token && !headers.Authorization) {
            headers.Authorization = `Bearer ${token}`;
        }
        const teamId = options.teamId ?? this.teamId;
        if (teamId && !headers['x-team-id']) {
            headers['x-team-id'] = teamId;
        }
        return headers;
    }
    buildUrl(path, params) {
        const url = new URL(path.startsWith('http') ? path : `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`);
        for (const [key, value] of Object.entries(params ?? {})) {
            if (value !== undefined) {
                url.searchParams.set(key, String(value));
            }
        }
        return url.toString();
    }
    parseJson(text) {
        try {
            return JSON.parse(text);
        }
        catch {
            return text;
        }
    }
}
//# sourceMappingURL=http.js.map