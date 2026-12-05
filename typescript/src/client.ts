import { DeviceAutomationSession } from './device-automation-session.js';
import { HttpClient } from './http.js';
import type {
  AuthResponse,
  ConsoleTokenResponse,
  Device,
  DeviceAutomationSessionOptions,
  DeviceFarm,
  DeviceFarmRun,
  JsonObject,
  Paginated,
  Proxy,
  ProxyCheckResponse,
  RotateTeamApiKeyResponse,
  Team,
  TeamApiKeyInfo,
  TelephortSdkOptions,
  Workflow,
} from './types.js';

export class TelephortClient {
  readonly http: HttpClient;
  private readonly options: TelephortSdkOptions;

  constructor(options: TelephortSdkOptions) {
    this.options = options;
    this.http = new HttpClient(options);
  }

  setAccessToken(accessToken: string | undefined): void {
    this.http.setAccessToken(accessToken);
    this.options.accessToken = accessToken;
  }

  setTeamId(teamId: string | undefined): void {
    this.http.setTeamId(teamId);
    this.options.teamId = teamId;
  }

  request<T>(path: string, options = {}): Promise<T> {
    return this.http.request<T>(path, options);
  }

  readonly auth = {
    register: (data: { email: string; password: string; name: string }) =>
      this.http.request<void>('/auth/register', { method: 'POST', body: data, requiresAuth: false }),
    login: (data: { email: string; password: string }) =>
      this.http.request<AuthResponse>('/auth/login', { method: 'POST', body: data, requiresAuth: false }),
    refreshToken: (refreshToken: string) =>
      this.http.request<AuthResponse>('/auth/token/refresh', {
        method: 'POST',
        body: { refresh_token: refreshToken },
        requiresAuth: false,
      }),
    verify2faToken: (data: { access_token: string; code: string }) =>
      this.http.request<AuthResponse>('/auth/token/2fa/verify', { method: 'POST', body: data, requiresAuth: false }),
  };

  readonly teams = {
    listMine: () => this.http.request<{ items: Team[] }>('/teams'),
    get: (teamId: string) => this.http.request<Team>(`/teams/${encodeURIComponent(teamId)}`),
    getApiKey: (teamId: string) =>
      this.http.request<TeamApiKeyInfo>(`/teams/${encodeURIComponent(teamId)}/api-key`),
    rotateApiKey: (teamId: string) =>
      this.http.request<RotateTeamApiKeyResponse>(`/teams/${encodeURIComponent(teamId)}/api-key/rotate`, {
        method: 'POST',
      }),
    revokeApiKey: (teamId: string) =>
      this.http.request<void>(`/teams/${encodeURIComponent(teamId)}/api-key`, { method: 'DELETE' }),
  };

  readonly devices = {
    publicAdb: (deviceId: string) => this.http.request<import('./types.js').PublicAdbAccess>(`/devices/${encodeURIComponent(deviceId)}/public-adb`),
    updatePublicAdb: (deviceId: string, settings: { enabled: boolean; allowed_ips: string[] }) =>
      this.http.request<import('./types.js').PublicAdbAccess>(`/devices/${encodeURIComponent(deviceId)}/public-adb`, { method: 'PATCH', body: settings }),
    list: (params?: { status?: string; region?: string; tag?: string; cursor?: string; limit?: number }) =>
      this.http.request<Paginated<Device>>('/devices', { params }),
    create: <T extends JsonObject = JsonObject>(data: T) =>
      this.http.request<Device>('/devices', { method: 'POST', body: data }),
    get: (deviceId: string) => this.http.request<Device>(`/devices/${encodeURIComponent(deviceId)}`),
    update: <T extends JsonObject = JsonObject>(deviceId: string, data: T) =>
      this.http.request<Device>(`/devices/${encodeURIComponent(deviceId)}`, { method: 'PATCH', body: data }),
    start: (deviceId: string) =>
      this.http.request<Device>(`/devices/${encodeURIComponent(deviceId)}/start`, { method: 'POST' }),
    stop: (deviceId: string) =>
      this.http.request<Device>(`/devices/${encodeURIComponent(deviceId)}/stop`, { method: 'POST' }),
    restart: (deviceId: string) =>
      this.http.request<Device>(`/devices/${encodeURIComponent(deviceId)}/restart`, { method: 'POST' }),
    delete: (deviceId: string) =>
      this.http.request<void>(`/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' }),
    consoleToken: (deviceId: string) =>
      this.http.request<ConsoleTokenResponse>(`/devices/${encodeURIComponent(deviceId)}/console/token`, {
        method: 'POST',
      }),
    metrics: (deviceId: string, params?: { from?: string; to?: string; rollup?: string }) =>
      this.http.request<JsonObject>(`/devices/${encodeURIComponent(deviceId)}/metrics`, { params }),
  };

  readonly proxies = {
    list: () => this.http.request<Paginated<Proxy>>('/proxies'),
    create: <T extends JsonObject = JsonObject>(data: T) =>
      this.http.request<Proxy>('/proxies', { method: 'POST', body: data }),
    update: <T extends JsonObject = JsonObject>(proxyId: string, data: T) =>
      this.http.request<Proxy>(`/proxies/${encodeURIComponent(proxyId)}`, { method: 'PATCH', body: data }),
    delete: (proxyId: string) => this.http.request<void>(`/proxies/${encodeURIComponent(proxyId)}`, { method: 'DELETE' }),
    check: (proxyId: string) =>
      this.http.request<ProxyCheckResponse>(`/proxies/${encodeURIComponent(proxyId)}/check`, { method: 'POST' }),
    checkOneOff: (data: { url: string; dns_ip?: string }) =>
      this.http.request<ProxyCheckResponse>('/proxies/check', { method: 'POST', body: data }),
  };

  readonly workflows = {
    list: () => this.http.request<Paginated<Workflow>>('/workflows'),
    get: (workflowId: string) => this.http.request<Workflow>(`/workflows/${encodeURIComponent(workflowId)}`),
    create: <T extends JsonObject = JsonObject>(data: T) =>
      this.http.request<Workflow>('/workflows', { method: 'POST', body: data }),
    update: <T extends JsonObject = JsonObject>(workflowId: string, data: T) =>
      this.http.request<Workflow>(`/workflows/${encodeURIComponent(workflowId)}`, { method: 'PATCH', body: data }),
    delete: (workflowId: string) =>
      this.http.request<void>(`/workflows/${encodeURIComponent(workflowId)}`, { method: 'DELETE' }),
  };

  readonly farms = {
    list: () => this.http.request<Paginated<DeviceFarm>>('/device-farms'),
    create: <T extends JsonObject = JsonObject>(data: T) =>
      this.http.request<DeviceFarm>('/device-farms', { method: 'POST', body: data }),
    delete: (farmId: string) =>
      this.http.request<void>(`/device-farms/${encodeURIComponent(farmId)}`, { method: 'DELETE' }),
    runs: () => this.http.request<Paginated<DeviceFarmRun>>('/device-farm-runs'),
    run: <T extends JsonObject = JsonObject>(farmId: string, data: T) =>
      this.http.request<DeviceFarmRun>(`/device-farms/${encodeURIComponent(farmId)}/runs`, {
        method: 'POST',
        body: data,
      }),
  };

  readonly mcp = {
    call: <T = unknown>(body: unknown, mcpApiKey: string) =>
      this.http.request<T>('/mcp', {
        method: 'POST',
        body,
        requiresAuth: false,
        headers: {
          Authorization: `Bearer ${mcpApiKey}`,
          Accept: 'application/json, text/event-stream',
        },
      }),
    health: () => this.http.request<JsonObject>('/mcp/health', { requiresAuth: false }),
  };

  async connectDeviceAutomation(
    deviceId: string,
    options: Partial<Omit<DeviceAutomationSessionOptions, 'deviceId' | 'webrtcToken' | 'signalingUrl'>> & {
      signalingUrl?: string;
      webrtcToken?: string;
    } = {},
  ): Promise<DeviceAutomationSession> {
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

function inferSignalingUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/ws/connect_client';
  url.search = '';
  url.hash = '';
  return url.toString();
}
