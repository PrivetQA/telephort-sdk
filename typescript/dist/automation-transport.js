import { TelephortAutomationError } from './errors.js';
const KIND_DATA = 0x01;
const KIND_APPROVE = 0x02;
const KIND_ERROR = 0x03;
const HEADER_SIZE = 21;
const MAX_FRAME = 50_000;
const MAX_PAYLOAD = MAX_FRAME - HEADER_SIZE;
const QUEUE_DEPTH = 20;
const APPROVE_TIMEOUT_MS = 5_000;
const REASSEMBLY_TIMEOUT_MS = 5_000;
const MAX_MSG_SIZE = 16 * 1024 * 1024;
export class AutomationTransportEndpoint {
    sendBytes;
    onMessage;
    onPeerError;
    onProgress;
    outboundQueue = [];
    rxState = new Map();
    approveWaiter = null;
    sending = false;
    gcTimer;
    constructor(sendBytes, onMessage, onPeerError, onProgress) {
        this.sendBytes = sendBytes;
        this.onMessage = onMessage;
        this.onPeerError = onPeerError;
        this.onProgress = onProgress;
        this.gcTimer = setInterval(() => this.gc(), 1000);
    }
    destroy(reason = 'transport destroyed') {
        clearInterval(this.gcTimer);
        if (this.approveWaiter) {
            this.approveWaiter.reject(new Error(reason));
            this.approveWaiter = null;
        }
        for (const item of this.outboundQueue) {
            item.reject(new Error(reason));
        }
        this.outboundQueue.length = 0;
        this.rxState.clear();
    }
    feed(buffer) {
        const frame = decodeFrame(buffer);
        if (frame) {
            this.feedFrame(frame);
        }
    }
    async sendMessage(msgId, payload) {
        if (payload.byteLength > MAX_MSG_SIZE) {
            throw new TelephortAutomationError(`payload too large: ${payload.byteLength}`, 'payload_too_large');
        }
        return new Promise((resolve, reject) => {
            this.outboundQueue.push({ msgId, payload, resolve, reject });
            void this.pump();
        });
    }
    feedFrame(frame) {
        switch (frame.kind) {
            case KIND_DATA:
                this.handleData(frame);
                return;
            case KIND_APPROVE:
                this.handleApprove(frame);
                return;
            case KIND_ERROR:
                this.handleError(frame);
                return;
            default:
                return;
        }
    }
    async pump() {
        if (this.sending) {
            return;
        }
        this.sending = true;
        try {
            while (this.outboundQueue.length > 0) {
                const item = this.outboundQueue.shift();
                if (!item) {
                    continue;
                }
                try {
                    await this.sendOne(item.msgId, item.payload);
                    item.resolve();
                }
                catch (error) {
                    item.reject(error);
                }
            }
        }
        finally {
            this.sending = false;
        }
    }
    async sendOne(msgId, payload) {
        const msgSize = payload.byteLength;
        const total = msgSize === 0 ? 1 : Math.ceil(msgSize / MAX_PAYLOAD);
        let offset = 0;
        for (let idx = 0; idx < total; idx += 1) {
            const end = Math.min(offset + MAX_PAYLOAD, msgSize);
            const chunk = payload.slice(offset, end);
            offset = end;
            this.sendBytes(encodeFrame({ kind: KIND_DATA, msgId, total, idx, msgSize, payload: chunk }));
            await this.waitForApprove(msgId, idx);
        }
    }
    waitForApprove(msgId, idx) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                if (this.approveWaiter?.timer === timer) {
                    this.approveWaiter = null;
                }
                reject(new TelephortAutomationError('approve_timeout', 'approve_timeout'));
            }, APPROVE_TIMEOUT_MS);
            this.approveWaiter = { msgId, idx, resolve, reject, timer };
        });
    }
    handleApprove(frame) {
        const waiter = this.approveWaiter;
        if (!waiter || waiter.msgId !== frame.msgId || waiter.idx !== frame.idx) {
            return;
        }
        clearTimeout(waiter.timer);
        this.approveWaiter = null;
        waiter.resolve();
    }
    handleData(frame) {
        if (frame.total < 1 || frame.idx >= frame.total) {
            this.sendError(frame.msgId, 'invalid_chunk_idx', `idx=${frame.idx} total=${frame.total}`);
            this.rxState.delete(frame.msgId);
            return;
        }
        if (frame.msgSize > MAX_MSG_SIZE) {
            this.sendError(frame.msgId, 'payload_too_large', `msgSize=${frame.msgSize}`);
            this.rxState.delete(frame.msgId);
            return;
        }
        let state = this.rxState.get(frame.msgId);
        if (!state) {
            if (frame.idx !== 0) {
                this.sendError(frame.msgId, 'invalid_chunk_idx', `first chunk has idx=${frame.idx}, expected 0`);
                return;
            }
            if (this.rxState.size >= QUEUE_DEPTH) {
                this.sendError(frame.msgId, 'queue_full', `receiver inflight msgs = ${this.rxState.size}`);
                return;
            }
            state = {
                total: frame.total,
                msgSize: frame.msgSize,
                written: 0,
                parts: new Array(frame.total),
                nextIdx: 0,
                lastChunkAt: Date.now(),
            };
            this.rxState.set(frame.msgId, state);
        }
        if (frame.idx !== state.nextIdx || frame.total !== state.total || frame.msgSize !== state.msgSize) {
            this.sendError(frame.msgId, 'invalid_chunk_idx', `expected idx=${state.nextIdx}, got idx=${frame.idx}`);
            this.rxState.delete(frame.msgId);
            return;
        }
        const newWritten = state.written + frame.payload.byteLength;
        if (newWritten > state.msgSize) {
            this.sendError(frame.msgId, 'chunk_size_mismatch', `would exceed msgSize=${state.msgSize}`);
            this.rxState.delete(frame.msgId);
            return;
        }
        state.parts[frame.idx] = frame.payload;
        state.written = newWritten;
        state.nextIdx += 1;
        state.lastChunkAt = Date.now();
        this.sendBytes(encodeFrame({ kind: KIND_APPROVE, msgId: frame.msgId, total: 1, idx: frame.idx, msgSize: 0 }));
        this.onProgress?.(frame.msgId);
        if (state.nextIdx !== state.total) {
            return;
        }
        if (state.written !== state.msgSize) {
            this.sendError(frame.msgId, 'chunk_size_mismatch', `got ${state.written}, expected ${state.msgSize}`);
            this.rxState.delete(frame.msgId);
            return;
        }
        this.rxState.delete(frame.msgId);
        const out = new Uint8Array(state.msgSize);
        let offset = 0;
        for (const part of state.parts) {
            out.set(new Uint8Array(part), offset);
            offset += part.byteLength;
        }
        this.onMessage(frame.msgId, out.buffer);
    }
    handleError(frame) {
        let parsed = null;
        try {
            parsed = JSON.parse(new TextDecoder().decode(new Uint8Array(frame.payload)));
        }
        catch {
            parsed = null;
        }
        const code = parsed?.code ?? 'unknown';
        const message = parsed?.message ?? '';
        const refMsgId = frame.msgId !== 0 ? frame.msgId : (parsed?.msgId ?? null);
        if (refMsgId !== null) {
            this.rxState.delete(refMsgId);
        }
        if (this.approveWaiter && this.approveWaiter.msgId === refMsgId) {
            clearTimeout(this.approveWaiter.timer);
            const waiter = this.approveWaiter;
            this.approveWaiter = null;
            waiter.reject(new TelephortAutomationError(`peer ERROR: ${code}`, code));
        }
        this.onPeerError?.(code, message, refMsgId);
    }
    sendError(msgId, code, message) {
        const payload = new TextEncoder().encode(JSON.stringify({ code, message, msgId }));
        this.sendBytes(encodeFrame({ kind: KIND_ERROR, msgId, total: 1, idx: 0, msgSize: payload.byteLength, payload: payload.buffer }));
    }
    gc() {
        const now = Date.now();
        for (const [msgId, state] of this.rxState) {
            if (now - state.lastChunkAt > REASSEMBLY_TIMEOUT_MS) {
                this.rxState.delete(msgId);
            }
        }
    }
}
function encodeFrame(frame) {
    const payloadLen = frame.payload ? frame.payload.byteLength : 0;
    const buffer = new ArrayBuffer(HEADER_SIZE + payloadLen);
    const view = new DataView(buffer);
    view.setUint8(0, frame.kind);
    view.setBigUint64(1, BigInt(frame.msgId), true);
    view.setUint16(9, frame.total, true);
    view.setUint16(11, frame.idx, true);
    view.setUint32(13, frame.msgSize, true);
    view.setUint32(17, payloadLen, true);
    if (payloadLen > 0 && frame.payload) {
        new Uint8Array(buffer, HEADER_SIZE).set(new Uint8Array(frame.payload));
    }
    return buffer;
}
function decodeFrame(buffer) {
    if (buffer.byteLength < HEADER_SIZE) {
        return null;
    }
    const view = new DataView(buffer);
    const kind = view.getUint8(0);
    const msgId = Number(view.getBigUint64(1, true));
    const total = view.getUint16(9, true);
    const idx = view.getUint16(11, true);
    const msgSize = view.getUint32(13, true);
    const payloadLen = view.getUint32(17, true);
    if (payloadLen > MAX_PAYLOAD || buffer.byteLength < HEADER_SIZE + payloadLen) {
        return null;
    }
    return {
        kind,
        msgId,
        total,
        idx,
        msgSize,
        payload: payloadLen > 0 ? buffer.slice(HEADER_SIZE, HEADER_SIZE + payloadLen) : new ArrayBuffer(0),
    };
}
//# sourceMappingURL=automation-transport.js.map