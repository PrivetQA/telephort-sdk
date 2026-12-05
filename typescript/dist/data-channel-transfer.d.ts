/** Small SCTP messages avoid large-message fragmentation stalls across browsers. */
export declare const DATA_CHANNEL_CHUNK_SIZE: number;
export declare function waitForDataChannelBuffer(channel: RTCDataChannel, timeoutMs?: number, signal?: AbortSignal): Promise<void>;
export type CameraFileUploadProgress = {
    sent: number;
    total: number;
};
/** Ordered camera chunk protocol, with bounded ACK and SCTP windows. */
export declare function uploadCameraFileOverChannel(args: {
    channel: RTCDataChannel;
    file: Blob | Uint8Array;
    filename: string;
    msgId: number;
    chunkSize?: number;
    timeoutMs?: number;
    onProgress?: (progress: CameraFileUploadProgress) => void;
}): Promise<void>;
//# sourceMappingURL=data-channel-transfer.d.ts.map