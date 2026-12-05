export type AdbPushProgress = {
    sent: number;
    total: number;
};
export type AdbSessionOptions = {
    send: (frame: ArrayBuffer) => void;
    /** Wait until adb-channel is open; return the channel for bufferedAmount. */
    waitForChannel: (timeoutMs?: number) => Promise<RTCDataChannel>;
};
/** Select a public shared-storage directory that Android apps commonly index. */
export declare function sharedStoragePathForFile(fileName: string, mimeType?: string): string;
export declare function shouldScanSharedStorageFile(fileName: string, mimeType?: string): boolean;
export declare class AdbSession {
    private readonly options;
    private receiveBuffer;
    private nextLocalId;
    private readonly streams;
    private connected;
    private failed;
    private channel;
    private protocolVersion;
    private maxPayload;
    private delayedAck;
    private started;
    private sendChain;
    private sendController;
    private readonly shellStreams;
    private readonly onChannelClosed;
    private detachChannel;
    constructor(options: AdbSessionOptions);
    private sendFrame;
    private packet;
    reset(): void;
    feed(data: ArrayBuffer | ArrayBufferView): void;
    initialize(timeoutMs?: number): Promise<void>;
    shell(command: string, timeoutMs?: number): Promise<string>;
    exec(command: string, timeoutMs?: number): Promise<Uint8Array>;
    shellOpen(timeoutMs?: number): Promise<{
        shellId: string;
    }>;
    shellWrite(shellId: string, bytes: Uint8Array, timeoutMs?: number): Promise<{
        byteLength: number;
    }>;
    shellRead(shellId: string, timeoutMs?: number): Promise<{
        output: Uint8Array;
        text: string;
        closed: boolean;
    }>;
    shellClose(shellId: string): Promise<{
        closed: boolean;
    }>;
    /**
     * Binary ADB SYNC push — max chunk size + bufferedAmount backpressure.
     */
    pushFile(data: Uint8Array, remotePath: string, options?: {
        mode?: number;
        timeoutMs?: number;
        onProgress?: (progress: AdbPushProgress) => void;
    }): Promise<void>;
    /** Binary ADB SYNC pull from the Android device. */
    pullFile(remotePath: string, options?: {
        timeoutMs?: number;
        onProgress?: (progress: AdbPushProgress) => void;
    }): Promise<Uint8Array>;
    installApk(file: File | Blob | Uint8Array, options?: {
        fileName?: string;
        timeoutMs?: number;
        onProgress?: (progress: AdbPushProgress & {
            phase: 'push' | 'install';
        }) => void;
    }): Promise<{
        remotePath: string;
        output: string;
    }>;
    installSplitApks(apks: Uint8Array[], options?: {
        timeoutMs?: number;
        onProgress?: (progress: AdbPushProgress & {
            phase: 'push' | 'install';
        }) => void;
    }): Promise<{
        output: string;
    }>;
    private runInstallCommand;
    private openStream;
    private writeStream;
    private readSyncStatus;
    private readSyncFrame;
    private readStreamBytes;
    private handlePacket;
    private finishStream;
    private fail;
}
//# sourceMappingURL=adb-session.d.ts.map