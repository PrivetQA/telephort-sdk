import type { RequestOptions, TelephortSdkOptions } from './types.js';
export declare class HttpClient {
    private accessToken?;
    private teamId?;
    private readonly baseUrl;
    private readonly timeoutMs;
    private readonly fetchImpl;
    constructor(options: TelephortSdkOptions);
    setAccessToken(accessToken: string | undefined): void;
    setTeamId(teamId: string | undefined): void;
    request<T>(path: string, options?: RequestOptions): Promise<T>;
    private buildHeaders;
    private buildUrl;
    private parseJson;
}
//# sourceMappingURL=http.d.ts.map