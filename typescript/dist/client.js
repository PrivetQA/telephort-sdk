import { DeviceAutomationSession } from './device-automation-session.js';
import { HttpClient } from './http.js';
export class TelephortClient {
    http;
    options;
    constructor(options) {
        this.options = options;
        this.http = new HttpClient(options);
    }
    setAccessToken(accessToken) {
        this.http.setAccessToken(accessToken);
        this.options.accessToken = accessToken;
    }
    setTeamId(teamId) {
        this.http.setTeamId(teamId);
        this.options.teamId = teamId;
    }
    request(path, options = {}) {
        return this.http.request(path, options);
    }
    auth = {
        register: (data) => this.http.request('/auth/register', { method: 'POST', body: data, requiresAuth: false }),
        login: (data) => this.http.request('/auth/login', { method: 'POST', body: data, requiresAuth: false }),
        refreshToken: (refreshToken) => this.http.request('/auth/token/refresh', {
            method: 'POST',
            body: { refresh_token: refreshToken },
            requiresAuth: false,
        }),
        verify2faToken: (data) => this.http.request('/auth/token/2fa/verify', { method: 'POST', body: data, requiresAuth: false }),
    };
    teams = {
        listMine: () => this.http.request('/teams'),
        get: (teamId) => this.http.request(`/teams/${encodeURIComponent(teamId)}`),
        getApiKey: (teamId) => this.http.request(`/teams/${encodeURIComponent(teamId)}/api-key`),
        rotateApiKey: (teamId) => this.http.request(`/teams/${encodeURIComponent(teamId)}/api-key/rotate`, {
            method: 'POST',
        }),
        revokeApiKey: (teamId) => this.http.request(`/teams/${encodeURIComponent(teamId)}/api-key`, { method: 'DELETE' }),
    };
    devices = {
        publicAdb: (deviceId) => this.http.request(`/devices/${encodeURIComponent(deviceId)}/public-adb`),
        updatePublicAdb: (deviceId, settings) => this.http.request(`/devices/${encodeURIComponent(deviceId)}/public-adb`, { method: 'PATCH', body: settings }),
        list: (params) => this.http.request('/devices', { params }),
        create: (data) => this.http.request('/devices', { method: 'POST', body: data }),
        get: (deviceId) => this.http.request(`/devices/${encodeURIComponent(deviceId)}`),
        update: (deviceId, data) => this.http.request(`/devices/${encodeURIComponent(deviceId)}`, { method: 'PATCH', body: data }),
        start: (deviceId) => this.http.request(`/devices/${encodeURIComponent(deviceId)}/start`, { method: 'POST' }),
        stop: (deviceId) => this.http.request(`/devices/${encodeURIComponent(deviceId)}/stop`, { method: 'POST' }),
        restart: (deviceId) => this.http.request(`/devices/${encodeURIComponent(deviceId)}/restart`, { method: 'POST' }),
        delete: (deviceId) => this.http.request(`/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' }),
        consoleToken: (deviceId) => this.http.request(`/devices/${encodeURIComponent(deviceId)}/console/token`, {
            method: 'POST',
        }),
        metrics: (deviceId, params) => this.http.request(`/devices/${encodeURIComponent(deviceId)}/metrics`, { params }),
    };
    proxies = {
        list: () => this.http.request('/proxies'),
        create: (data) => this.http.request('/proxies', { method: 'POST', body: data }),
        update: (proxyId, data) => this.http.request(`/proxies/${encodeURIComponent(proxyId)}`, { method: 'PATCH', body: data }),
        delete: (proxyId) => this.http.request(`/proxies/${encodeURIComponent(proxyId)}`, { method: 'DELETE' }),
        check: (proxyId) => this.http.request(`/proxies/${encodeURIComponent(proxyId)}/check`, { method: 'POST' }),
        checkOneOff: (data) => this.http.request('/proxies/check', { method: 'POST', body: data }),
    };
    workflows = {
        list: () => this.http.request('/workflows'),
        get: (workflowId) => this.http.request(`/workflows/${encodeURIComponent(workflowId)}`),
        create: (data) => this.http.request('/workflows', { method: 'POST', body: data }),
        update: (workflowId, data) => this.http.request(`/workflows/${encodeURIComponent(workflowId)}`, { method: 'PATCH', body: data }),
        delete: (workflowId) => this.http.request(`/workflows/${encodeURIComponent(workflowId)}`, { method: 'DELETE' }),
    };
    farms = {
        list: () => this.http.request('/device-farms'),
        create: (data) => this.http.request('/device-farms', { method: 'POST', body: data }),
        delete: (farmId) => this.http.request(`/device-farms/${encodeURIComponent(farmId)}`, { method: 'DELETE' }),
        runs: () => this.http.request('/device-farm-runs'),
        run: (farmId, data) => this.http.request(`/device-farms/${encodeURIComponent(farmId)}/runs`, {
            method: 'POST',
            body: data,
        }),
    };
    mcp = {
        call: (body, mcpApiKey) => this.http.request('/mcp', {
            method: 'POST',
            body,
            requiresAuth: false,
            headers: {
                Authorization: `Bearer ${mcpApiKey}`,
                Accept: 'application/json, text/event-stream',
            },
        }),
        health: () => this.http.request('/mcp/health', { requiresAuth: false }),
    };
    async connectDeviceAutomation(deviceId, options = {}) {
        const token = options.webrtcToken ?? (await this.devices.consoleToken(deviceId)).webrtc_token;
        const signalingUrl = options.signalingUrl ?? this.options.signalingUrl ?? inferSignalingUrl(this.options.baseUrl);
        const session = new DeviceAutomationSession({
            deviceId,
            teamId: options.teamId ?? this.options.teamId,
            webrtcToken: token,
            signalingUrl,
            timeoutMs: options.timeoutMs ?? this.options.timeoutMs,
            runtime: options.runtime ?? this.options.webrtc,
        });
        await session.connect();
        return session;
    }
}
function inferSignalingUrl(baseUrl) {
    const url = new URL(baseUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = '/ws/connect_client';
    url.search = '';
    url.hash = '';
    return url.toString();
}
//# sourceMappingURL=client.js.map