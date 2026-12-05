import { DeviceAutomationSession } from './device-automation-session.js';
import { HttpClient } from './http.js';
import type { AuthResponse, ConsoleTokenResponse, Device, DeviceAutomationSessionOptions, DeviceFarm, DeviceFarmRun, JsonObject, Paginated, Proxy, ProxyCheckResponse, RotateTeamApiKeyResponse, Team, TeamApiKeyInfo, TelephortSdkOptions, Workflow } from './types.js';
export declare class TelephortClient {
    readonly http: HttpClient;
    private readonly options;
    constructor(options: TelephortSdkOptions);
    setAccessToken(accessToken: string | undefined): void;
    setTeamId(teamId: string | undefined): void;
    request<T>(path: string, options?: {}): Promise<T>;
    readonly auth: {
        register: (data: {
            email: string;
            password: string;
            name: string;
        }) => Promise<void>;
        login: (data: {
            email: string;
            password: string;
        }) => Promise<AuthResponse>;
        refreshToken: (refreshToken: string) => Promise<AuthResponse>;
        verify2faToken: (data: {
            access_token: string;
            code: string;
        }) => Promise<AuthResponse>;
    };
    readonly teams: {
        listMine: () => Promise<{
            items: Team[];
        }>;
        get: (teamId: string) => Promise<Team>;
        getApiKey: (teamId: string) => Promise<TeamApiKeyInfo>;
        rotateApiKey: (teamId: string) => Promise<RotateTeamApiKeyResponse>;
        revokeApiKey: (teamId: string) => Promise<void>;
    };
    readonly devices: {
        publicAdb: (deviceId: string) => Promise<import("./types.js").PublicAdbAccess>;
        updatePublicAdb: (deviceId: string, settings: {
            enabled: boolean;
            allowed_ips: string[];
        }) => Promise<import("./types.js").PublicAdbAccess>;
        list: (params?: {
            status?: string;
            region?: string;
            tag?: string;
            cursor?: string;
            limit?: number;
        }) => Promise<Paginated<Device>>;
        create: <T extends JsonObject = JsonObject>(data: T) => Promise<Device>;
        get: (deviceId: string) => Promise<Device>;
        update: <T extends JsonObject = JsonObject>(deviceId: string, data: T) => Promise<Device>;
        start: (deviceId: string) => Promise<Device>;
        stop: (deviceId: string) => Promise<Device>;
        restart: (deviceId: string) => Promise<Device>;
        delete: (deviceId: string) => Promise<void>;
        consoleToken: (deviceId: string) => Promise<ConsoleTokenResponse>;
        metrics: (deviceId: string, params?: {
            from?: string;
            to?: string;
            rollup?: string;
        }) => Promise<JsonObject>;
    };
    readonly proxies: {
        list: () => Promise<Paginated<Proxy>>;
        create: <T extends JsonObject = JsonObject>(data: T) => Promise<Proxy>;
        update: <T extends JsonObject = JsonObject>(proxyId: string, data: T) => Promise<Proxy>;
        delete: (proxyId: string) => Promise<void>;
        check: (proxyId: string) => Promise<ProxyCheckResponse>;
        checkOneOff: (data: {
            url: string;
            dns_ip?: string;
        }) => Promise<ProxyCheckResponse>;
    };
    readonly workflows: {
        list: () => Promise<Paginated<Workflow>>;
        get: (workflowId: string) => Promise<Workflow>;
        create: <T extends JsonObject = JsonObject>(data: T) => Promise<Workflow>;
        update: <T extends JsonObject = JsonObject>(workflowId: string, data: T) => Promise<Workflow>;
        delete: (workflowId: string) => Promise<void>;
    };
    readonly farms: {
        list: () => Promise<Paginated<DeviceFarm>>;
        create: <T extends JsonObject = JsonObject>(data: T) => Promise<DeviceFarm>;
        delete: (farmId: string) => Promise<void>;
        runs: () => Promise<Paginated<DeviceFarmRun>>;
        run: <T extends JsonObject = JsonObject>(farmId: string, data: T) => Promise<DeviceFarmRun>;
    };
    readonly mcp: {
        call: <T = unknown>(body: unknown, mcpApiKey: string) => Promise<T>;
        health: () => Promise<JsonObject>;
    };
    connectDeviceAutomation(deviceId: string, options?: Partial<Omit<DeviceAutomationSessionOptions, 'deviceId' | 'webrtcToken' | 'signalingUrl'>> & {
        signalingUrl?: string;
        webrtcToken?: string;
    }): Promise<DeviceAutomationSession>;
}
//# sourceMappingURL=client.d.ts.map