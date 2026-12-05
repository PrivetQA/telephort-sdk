import type { TelephortErrorBody } from './types.js';
export declare class TelephortApiError extends Error {
    readonly status: number;
    readonly body?: (TelephortErrorBody | unknown) | undefined;
    readonly name = "TelephortApiError";
    constructor(message: string, status: number, body?: (TelephortErrorBody | unknown) | undefined);
}
export declare class TelephortAutomationError extends Error {
    readonly code: string;
    readonly causeValue?: unknown | undefined;
    readonly name = "TelephortAutomationError";
    constructor(message: string, code?: string, causeValue?: unknown | undefined);
}
//# sourceMappingURL=errors.d.ts.map