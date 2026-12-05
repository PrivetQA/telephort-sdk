export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = {
    [key: string]: JsonValue | undefined;
};
export type TelephortSdkOptions = {
    baseUrl: string;
    accessToken?: string;
    teamId?: string;
    timeoutMs?: number;
    signalingUrl?: string;
    fetch?: typeof fetch;
    webrtc?: WebRtcRuntime;
};
export type WebRtcRuntime = {
    WebSocket?: WebSocketConstructor;
    RTCPeerConnection?: typeof RTCPeerConnection;
    RTCIceCandidate?: typeof RTCIceCandidate;
};
export type WebSocketConstructor = new (url: string) => WebSocketLike;
export type WebSocketLike = {
    readyState: number;
    send(data: string | ArrayBuffer | ArrayBufferView): void;
    close(code?: number, reason?: string): void;
    addEventListener?: (type: string, listener: (event: unknown) => void, options?: unknown) => void;
    removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
    onopen?: ((event: unknown) => void) | null;
    onmessage?: ((event: {
        data: unknown;
    }) => void) | null;
    onerror?: ((event: unknown) => void) | null;
    onclose?: ((event: unknown) => void) | null;
};
export type RequestOptions = {
    method?: string;
    params?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    headers?: Record<string, string | undefined>;
    accessToken?: string;
    teamId?: string;
    requiresAuth?: boolean;
    timeoutMs?: number;
};
export type TelephortErrorBody = {
    error?: string;
    message?: string;
    details?: unknown;
    requestId?: string;
};
export type Paginated<T> = {
    items: T[];
    total?: number;
    limit?: number;
    page?: number;
    next_cursor?: string;
};
export type AuthResponse = {
    user: User;
    tokens: TokenPair;
    two_factor_verified?: boolean;
    two_factor_required?: boolean;
};
export type TokenPair = {
    access_token: string;
    refresh_token: string;
    expires_in: number;
};
export type User = {
    user_id: string;
    email: string;
    name: string;
    email_verified?: boolean;
    two_factor_enabled?: boolean;
    created_at?: string;
};
export type Team = {
    show_device_image_version?: boolean;
    id: string;
    name: string;
    slug?: string;
    max_running_devices?: number;
    max_running_gpu_devices?: number;
    max_running_cpu_devices?: number;
    created_at?: string;
    updated_at?: string;
};
export type TeamApiKeyInfo = {
    has_api_key: boolean;
    api_key_preview?: string;
    created_at?: string;
    last_used_at?: string;
};
export type RotateTeamApiKeyResponse = TeamApiKeyInfo & {
    api_key: string;
};
export type Device = JsonObject & {
    image_version?: string | null;
    public_adb?: PublicAdbAccess;
    id: string;
    name?: string;
    status?: string;
    team_id?: string;
    created_at?: string;
    updated_at?: string;
};
export type ConsoleTokenResponse = {
    webrtc_token: string;
    expires_at: string;
};
export type Proxy = JsonObject & {
    id: string;
    name: string;
    url: string;
    dns_ip?: string;
};
export type ProxyCheckResponse = JsonObject & {
    ip?: string;
    country?: string;
    state?: string;
    isp?: string;
    proxy?: boolean;
    /** Working DNS picked when the requested dns_ip failed; save the proxy with it. */
    dns_ip?: string;
    dns_ip_auto_selected?: boolean;
    /** Working DNS offered when a custom dns_ip failed. */
    suggested_dns_ip?: string;
};
export type Workflow = JsonObject & {
    id: string;
    name: string;
};
export type DeviceFarm = JsonObject & {
    id: string;
    name: string;
};
export type DeviceFarmRun = JsonObject & {
    id: string;
    farm_id?: string;
    workflow_id?: string;
    status?: string;
};
export type IceServer = {
    urls: string | string[];
    username?: string;
    credential?: string;
    password?: string;
};
export type SignalingEnvelope = {
    message_type?: string;
    payload?: Record<string, unknown>;
    ice_servers?: IceServer[];
    device_info?: Record<string, unknown>;
    error?: string;
};
export type DisplayInfo = {
    width: number;
    height: number;
    label: string;
};
export type AutomationEvent = {
    id: number;
    event: string;
    data: Record<string, unknown>;
};
export type ClipboardItem = {
    text?: string;
    html?: string;
    file?: {
        data: string;
        mime?: string;
        name?: string;
        size?: number;
    };
};
export type A11yBounds = {
    left: number;
    top: number;
    right: number;
    bottom: number;
};
export type A11yNode = {
    nodeId: string;
    className?: string;
    viewId?: string;
    text?: string;
    desc?: string;
    hint?: string;
    pane?: string;
    bounds: A11yBounds;
    flags?: string[];
    actions?: string[];
    inputType?: number;
    children?: A11yNode[];
};
export type A11yTreeResult = {
    windowId: number;
    pkg?: string;
    tree: A11yNode;
};
export type A11yFindResult = {
    windowId: number;
    pkg?: string;
    nodes: A11yNode[];
};
export type DeviceAutomationSessionOptions = {
    /** Forward raw ADB bytes; disable the SDK ADB parser and video/audio reception. */
    rawAdb?: boolean;
    deviceId: string;
    teamId?: string;
    webrtcToken: string;
    signalingUrl: string;
    timeoutMs?: number;
    runtime?: WebRtcRuntime;
};
export type PublicAdbAccess = {
    available?: boolean;
    enabled: boolean;
    allowed_ips: string[];
    hostname: string;
    port: number | null;
    endpoint: string | null;
};
//# sourceMappingURL=types.d.ts.map