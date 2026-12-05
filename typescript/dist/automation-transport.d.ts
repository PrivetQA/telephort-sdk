export declare class AutomationTransportEndpoint {
    private readonly sendBytes;
    private readonly onMessage;
    private readonly onPeerError?;
    private readonly onProgress?;
    private readonly outboundQueue;
    private readonly rxState;
    private approveWaiter;
    private sending;
    private readonly gcTimer;
    constructor(sendBytes: (buffer: ArrayBuffer) => void, onMessage: (msgId: number, payload: ArrayBuffer) => void, onPeerError?: ((code: string, message: string, msgId: number | null) => void) | undefined, onProgress?: ((msgId: number) => void) | undefined);
    destroy(reason?: string): void;
    feed(buffer: ArrayBuffer): void;
    sendMessage(msgId: number, payload: ArrayBuffer): Promise<void>;
    private feedFrame;
    private pump;
    private sendOne;
    private waitForApprove;
    private handleApprove;
    private handleData;
    private handleError;
    private sendError;
    private gc;
}
//# sourceMappingURL=automation-transport.d.ts.map