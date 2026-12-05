/** Small SCTP messages avoid large-message fragmentation stalls across browsers. */
export const DATA_CHANNEL_CHUNK_SIZE = 16 * 1024;
const BUFFER_HIGH = 512 * 1024;
const BUFFER_LOW = 128 * 1024;
export async function waitForDataChannelBuffer(channel, timeoutMs = 30_000, signal) {
    signal?.throwIfAborted();
    if (channel.readyState !== 'open')
        throw new Error('Transfer channel closed');
    if (channel.bufferedAmount <= BUFFER_HIGH)
        return;
    await new Promise((resolve, reject) => {
        const cleanup = () => {
            clearInterval(poll);
            clearTimeout(timer);
            channel.removeEventListener('bufferedamountlow', check);
            channel.removeEventListener('close', closed);
            channel.removeEventListener('error', closed);
            signal?.removeEventListener('abort', aborted);
        };
        const fail = (error) => {
            cleanup();
            reject(error);
        };
        const closed = () => fail(new Error('Transfer channel closed'));
        const aborted = () => fail(signal?.reason);
        const check = () => {
            if (channel.readyState !== 'open')
                return closed();
            if (signal?.aborted)
                return aborted();
            if (channel.bufferedAmount <= BUFFER_LOW) {
                cleanup();
                resolve();
            }
        };
        const poll = setInterval(check, 10);
        const timer = setTimeout(() => fail(new Error('Transfer send buffer stalled')), timeoutMs);
        channel.bufferedAmountLowThreshold = BUFFER_LOW;
        channel.addEventListener('bufferedamountlow', check);
        channel.addEventListener('close', closed);
        channel.addEventListener('error', closed);
        signal?.addEventListener('abort', aborted, { once: true });
        check();
    });
}
/** Ordered camera chunk protocol, with bounded ACK and SCTP windows. */
export async function uploadCameraFileOverChannel(args) {
    const { channel, file, msgId, onProgress } = args;
    const name = new TextEncoder().encode(args.filename);
    const maxChunk = DATA_CHANNEL_CHUNK_SIZE - 17 - name.length;
    if (maxChunk < 1)
        throw new Error('Camera filename is too long');
    if (args.chunkSize !== undefined &&
        (!Number.isSafeInteger(args.chunkSize) || args.chunkSize < 1)) {
        throw new Error('Invalid camera chunk size');
    }
    const chunkSize = Math.min(args.chunkSize ?? maxChunk, maxChunk);
    const total = file instanceof Uint8Array ? file.byteLength : file.size;
    const count = Math.max(1, Math.ceil(total / chunkSize));
    const controller = new AbortController();
    const pending = new Map();
    let failure;
    let acked = 0;
    const fail = (reason) => {
        if (failure)
            return;
        failure = reason instanceof Error ? reason : new Error(String(reason));
        controller.abort(failure);
        for (const entry of pending.values()) {
            clearTimeout(entry.timer);
            entry.reject(failure);
        }
        pending.clear();
    };
    const closed = () => fail(new Error('Camera transfer channel closed'));
    const onMessage = (event) => {
        const data = event.data;
        if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data))
            return;
        const bytes = data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (bytes.length < 6)
            return;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (bytes[0] !== 2 || view.getUint32(2, false) !== msgId)
            return;
        const errorText = (offset) => {
            if (bytes.length < offset + 2)
                return 'Malformed camera chunk response';
            return new TextDecoder().decode(bytes.subarray(offset + 2, offset + 2 + view.getUint16(offset, false)));
        };
        if (bytes[1] === 0x81)
            return fail(new Error(errorText(6)));
        if (bytes[1] !== 0x82 && bytes[1] !== 0x83)
            return;
        if (bytes.length < 10)
            return fail(new Error('Malformed camera chunk response'));
        const chunkId = view.getUint32(6, false);
        const entry = pending.get(chunkId);
        if (!entry)
            return;
        if (bytes[1] === 0x83)
            return fail(new Error(errorText(10)));
        pending.delete(chunkId);
        clearTimeout(entry.timer);
        acked += entry.bytes;
        entry.resolve();
        try {
            onProgress?.({ sent: acked, total });
        }
        catch (error) {
            fail(error);
        }
    };
    channel.addEventListener('message', onMessage);
    channel.addEventListener('close', closed);
    channel.addEventListener('error', closed);
    try {
        onProgress?.({ sent: 0, total });
        for (let chunkId = 0; chunkId < count; chunkId++) {
            if (failure)
                throw failure;
            // About 1 MiB of unacknowledged data, independent of the file's size.
            while (pending.size >= 64)
                await Promise.race(Array.from(pending.values(), (entry) => entry.promise));
            const start = chunkId * chunkSize;
            const end = Math.min(start + chunkSize, total);
            const data = file instanceof Uint8Array
                ? file.subarray(start, end)
                : new Uint8Array(await file.slice(start, end).arrayBuffer());
            await waitForDataChannelBuffer(channel, args.timeoutMs, controller.signal);
            const frame = new Uint8Array(15 + (chunkId === 0 ? 2 + name.length : 0) + data.length);
            const view = new DataView(frame.buffer);
            frame[0] = 1;
            frame[1] = 3;
            view.setUint32(2, msgId, false);
            view.setUint32(6, count, false);
            view.setUint32(10, chunkId, false);
            frame[14] = chunkId === 0 ? 1 : 0;
            let offset = 15;
            if (chunkId === 0) {
                view.setUint16(offset, name.length, false);
                frame.set(name, offset + 2);
                offset += 2 + name.length;
            }
            frame.set(data, offset);
            let resolve;
            let reject;
            const promise = new Promise((res, rej) => {
                resolve = res;
                reject = rej;
            });
            promise.catch(() => undefined);
            const timer = setTimeout(() => fail(new Error('Timed out waiting for camera chunk ACK')), args.timeoutMs ?? 30_000);
            pending.set(chunkId, { promise, resolve, reject, timer, bytes: data.length });
            channel.send(frame.buffer);
        }
        await Promise.all(Array.from(pending.values(), (entry) => entry.promise));
        if (failure)
            throw failure;
    }
    catch (error) {
        fail(error);
        throw failure;
    }
    finally {
        for (const entry of pending.values())
            clearTimeout(entry.timer);
        channel.removeEventListener('message', onMessage);
        channel.removeEventListener('close', closed);
        channel.removeEventListener('error', closed);
    }
}
//# sourceMappingURL=data-channel-transfer.js.map