import { type AdbPushProgress } from './adb-session.js';
import type { A11yFindResult, A11yTreeResult, AutomationEvent, ClipboardItem, DeviceAutomationSessionOptions, DisplayInfo } from './types.js';
export type AdbShellReadResult = {
    output: Uint8Array;
    text: string;
    closed: boolean;
};
export type CameraControlUploadProgress = {
    sent: number;
    total: number;
};
export declare class DeviceAutomationSession {
    private readonly options;
    private readonly timeoutMs;
    private readonly transport;
    private readonly channelOpenDeferred;
    private readonly requiredChannelOpen;
    private readonly peerConnected;
    private readonly configReceived;
    private readonly terminated;
    private readonly primaryDisplayReady;
    private readonly outboundChannels;
    private readonly inboundChannels;
    private readonly openChannelLabels;
    private readonly pendingAutomationRequests;
    private readonly pendingIceCandidates;
    private readonly automationEventListeners;
    private readonly channelMessageListeners;
    private readonly adbSession;
    private readonly pendingCameraResponses;
    private ws;
    private pc;
    private allowIceCandidates;
    private closed;
    private nextRequestId;
    private nextCameraMsgId;
    private lastDeviceInfo?;
    private primaryDisplay?;
    readonly clipboard: {
        setText: (text: string, options?: {
            label?: string;
            pkg?: string;
            sensitive?: boolean;
            timeoutMs?: number;
        }) => Promise<Record<string, unknown>>;
        setItems: (items: ClipboardItem[], options?: {
            label?: string;
            pkg?: string;
            sensitive?: boolean;
            timeoutMs?: number;
        }) => Promise<Record<string, unknown>>;
        get: (options?: {
            preferredMimeTypes?: string[];
            timeoutMs?: number;
        }) => Promise<Record<string, unknown>>;
    };
    readonly accessibility: {
        tree: (args?: Record<string, unknown>, timeoutMs?: number) => Promise<A11yTreeResult>;
        find: (args: Record<string, unknown>, timeoutMs?: number) => Promise<A11yFindResult>;
        subscribe: (args?: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>>;
    };
    readonly actions: {
        tap: (args: {
            x: number;
            y: number;
            display?: string;
            durationMs?: number;
        }, timeoutMs?: number) => Promise<Record<string, unknown>>;
        inputText: (text: string, args?: {
            delayMs?: number;
            timeoutMs?: number;
        }) => Promise<Record<string, unknown>>;
        scroll: (args: {
            x?: number;
            y?: number;
            dx?: number;
            dy?: number;
            direction?: string;
            amount?: number;
        }, timeoutMs?: number) => Promise<Record<string, unknown>>;
        key: (args: {
            keyCode?: number;
            key?: string;
            action?: "down" | "up" | "press";
        }, timeoutMs?: number) => Promise<Record<string, unknown>>;
        raw: (op: string, args?: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>>;
    };
    readonly adb: {
        initialize: (timeoutMs?: number) => Promise<void>;
        exec: (command: string, timeoutMs?: number) => Promise<Uint8Array<ArrayBufferLike>>;
        shell: (command: string, timeoutMs?: number) => Promise<string>;
        pushFile: (data: Uint8Array | ArrayBuffer | ArrayBufferView, remotePath: string, options?: {
            mode?: string;
            timeoutMs?: number;
            onProgress?: (progress: AdbPushProgress) => void;
        }) => Promise<{
            remotePath: string;
            byteLength: number;
            mode?: string;
        }>;
        shellOpen: (timeoutMs?: number) => Promise<{
            shellId: string;
        }>;
        shellWrite: (shellId: string, input: string | Uint8Array | ArrayBuffer | ArrayBufferView, timeoutMs?: number) => Promise<{
            byteLength: number;
        }>;
        shellRead: (shellId: string, timeoutMs?: number) => Promise<AdbShellReadResult>;
        shellClose: (shellId: string) => Promise<{
            closed: boolean;
        }>;
        captureScreenshotPng: (timeoutMs?: number) => Promise<Uint8Array<ArrayBufferLike>>;
    };
    readonly camera: {
        setVideoSource: (source: "webrtc" | "file", filename?: string) => Promise<void>;
        downloadFileUrl: (args: {
            url: string;
            filename: string;
        }) => Promise<void>;
        uploadFile: (data: Uint8Array | ArrayBuffer | ArrayBufferView, filename: string, options?: {
            chunkSize?: number;
            onProgress?: (progress: CameraControlUploadProgress) => void;
        }) => Promise<void>;
        listFiles: () => Promise<{
            files: Array<{
                filename: string;
                size: number;
            }>;
        }>;
        deleteFiles: (filenames: string[]) => Promise<void>;
    };
    constructor(options: DeviceAutomationSessionOptions);
    get deviceId(): string;
    get deviceInfo(): Record<string, unknown> | undefined;
    getOpenChannelLabels(): string[];
    isConnected(): boolean;
    onAutomationEvent(listener: (event: AutomationEvent) => void): () => void;
    onDataChannelMessage(label: string, listener: (message: unknown) => void): () => void;
    connect(): Promise<void>;
    waitForAutomationChannel(timeoutMs?: number): Promise<void>;
    waitForDataChannel(label: string, timeoutMs?: number): Promise<RTCDataChannel>;
    sendDataChannel(label: string, data: string | ArrayBuffer | ArrayBufferView, timeoutMs?: number): Promise<void>;
    waitForPrimaryDisplay(timeoutMs?: number): Promise<DisplayInfo>;
    request(op: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
    initializeAdb(timeoutMs?: number): Promise<void>;
    adbExec(command: string, timeoutMs?: number): Promise<Uint8Array>;
    adbShell(command: string, timeoutMs?: number): Promise<string>;
    adbShellOpen(timeoutMs?: number): Promise<{
        shellId: string;
    }>;
    adbShellWrite(shellId: string, input: string | Uint8Array | ArrayBuffer | ArrayBufferView, timeoutMs?: number): Promise<{
        byteLength: number;
    }>;
    adbShellRead(shellId: string, timeoutMs?: number): Promise<AdbShellReadResult>;
    adbShellClose(shellId: string): Promise<{
        closed: boolean;
    }>;
    adbPushFile(data: Uint8Array | ArrayBuffer | ArrayBufferView, remotePath: string, options?: {
        mode?: string;
        timeoutMs?: number;
        onProgress?: (progress: AdbPushProgress) => void;
    }): Promise<{
        remotePath: string;
        byteLength: number;
        mode?: string;
    }>;
    captureScreenshotPng(timeoutMs?: number): Promise<Uint8Array>;
    setCameraVideoSource(source: 'webrtc' | 'file', filename?: string): Promise<void>;
    downloadCameraFileFromUrl(args: {
        url: string;
        filename: string;
    }): Promise<void>;
    uploadCameraFile(data: Uint8Array | ArrayBuffer | ArrayBufferView, filename: string, options?: {
        chunkSize?: number;
        onProgress?: (progress: CameraControlUploadProgress) => void;
    }): Promise<void>;
    listCameraFiles(): Promise<{
        files: Array<{
            filename: string;
            size: number;
        }>;
    }>;
    deleteCameraFiles(filenames: string[]): Promise<void>;
    close(reason?: Error): void;
    private createOutboundChannels;
    private attachChannel;
    private sendAutomationRequest;
    private handleAutomationPayload;
    private handleAutomationPeerError;
    private handleAutomationProgress;
    private sendAutomationFrame;
    private sendAdbFrame;
    private sendCameraControlFrame;
    private sendCameraControlCommand;
    private handleCameraControlChannelMessage;
    private handleAdbChannelMessage;
    private connectWebSocket;
    private handleSignalingMessage;
    private handleOffer;
    private handleAnswer;
    private handleRemoteIceCandidate;
    private flushPendingIceCandidates;
    private sendSignaling;
    private waitForChannel;
    private handleTrack;
    private fail;
    private resolveWebSocket;
    private resolveRTCPeerConnection;
    private resolveRTCIceCandidate;
}
//# sourceMappingURL=device-automation-session.d.ts.map