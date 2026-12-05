import { DATA_CHANNEL_CHUNK_SIZE, waitForDataChannelBuffer } from './data-channel-transfer.js';

/** Shared browser/Node ADB transport. Negotiate credit-based writes when available. */

const ADB_HEADER_SIZE = 24;
const ADB_COMMAND_CNXN = 0x4e584e43;
const ADB_COMMAND_OPEN = 0x4e45504f;
const ADB_COMMAND_OKAY = 0x59414b4f;
const ADB_COMMAND_CLSE = 0x45534c43;
const ADB_COMMAND_WRTE = 0x45545257;
const ADB_DEFAULT_TIMEOUT_MS = 30_000;
/** Max ADB SYNC DATA payload (protocol limit). */
const ADB_SYNC_MAX_DATA = 64 * 1024;
const ADB_SYNC_MAX_RECV_DATA = 1024 * 1024;
/** Keep SCTP send buffer from overflowing while staying near line rate. */
const ADB_MAX_PAYLOAD = 1024 * 1024;
const ADB_RECEIVE_WINDOW = 4 * 1024 * 1024;
const ADB_VERSION = 0x01000001;

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
  settled: boolean;
};

type AdbPacket = {
  command: number;
  arg0: number;
  arg1: number;
  payload: Uint8Array;
};

type AdbStreamState = {
  localId: number;
  shellId?: string;
  sendCredit: number;
  writeChain: Promise<void>;
  remoteId?: number;
  output: Uint8Array[];
  /** Leftover bytes after a partial sync-status read. */
  readLeftover: Uint8Array;
  outputWaiters: Deferred<void>[];
  writeOkayWaiters: Deferred<void>[];
  openDeferred: Deferred<void>;
  closeDeferred: Deferred<void>;
  closed: boolean;
};

export type AdbPushProgress = {
  sent: number;
  total: number;
};

export type AdbSessionOptions = {
  send: (frame: ArrayBuffer) => void;
  /** Wait until adb-channel is open; return the channel for bufferedAmount. */
  waitForChannel: (timeoutMs?: number) => Promise<RTCDataChannel>;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const state: Deferred<T> = {
    promise: new Promise<T>((res, rej) => {
      resolve = (value) => {
        state.settled = true;
        res(value);
      };
      reject = (reason) => {
        state.settled = true;
        rej(reason);
      };
    }),
    resolve,
    reject,
    settled: false,
  };
  state.promise.catch(() => undefined);
  return state;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function setU32LE(array: Uint8Array, offset: number, value: number): void {
  array[offset] = value & 0xff;
  array[offset + 1] = (value >> 8) & 0xff;
  array[offset + 2] = (value >> 16) & 0xff;
  array[offset + 3] = (value >> 24) & 0xff;
}

function getU32LE(array: Uint8Array, offset: number): number {
  return (
    (array[offset] |
      (array[offset + 1] << 8) |
      (array[offset + 2] << 16) |
      (array[offset + 3] << 24)) >>>
    0
  );
}

function computeAdbChecksum(array: Uint8Array): number {
  let checksum = 0;
  for (let i = 0; i < array.length; i += 1) {
    checksum = (checksum + (array[i] ?? 0)) & 0xffffffff;
  }
  return checksum >>> 0;
}

function encodeAdbPacket(
  command: number,
  arg0: number,
  arg1: number,
  payload: Uint8Array = new Uint8Array(0),
  checksum = true,
): ArrayBuffer {
  const buffer = new ArrayBuffer(ADB_HEADER_SIZE + payload.length);
  const array = new Uint8Array(buffer);
  setU32LE(array, 0, command);
  setU32LE(array, 4, arg0);
  setU32LE(array, 8, arg1);
  setU32LE(array, 12, payload.length);
  setU32LE(array, 16, checksum ? computeAdbChecksum(payload) : 0);
  setU32LE(array, 20, (command ^ 0xffffffff) >>> 0);
  array.set(payload, ADB_HEADER_SIZE);
  return buffer;
}

function concatUint8Arrays(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function encodeSyncRequest(id: string, data: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(8 + data.length);
  const idBytes = new TextEncoder().encode(id);
  if (idBytes.length !== 4) {
    throw new Error(`ADB sync id must be 4 bytes, got ${id}`);
  }
  out.set(idBytes, 0);
  setU32LE(out, 4, data.length);
  out.set(data, 8);
  return out;
}

function encodeSyncRequestLength(id: string, length: number): Uint8Array {
  const out = new Uint8Array(8);
  const idBytes = new TextEncoder().encode(id);
  out.set(idBytes, 0);
  setU32LE(out, 4, length >>> 0);
  return out;
}

function encodeCredit(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  setU32LE(bytes, 0, value);
  return bytes;
}

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function sanitizeRemoteFileName(name: string): string {
  const base = name.replace(/^.*[/\\]/, '').replace(/[^a-zA-Z0-9._+-]+/g, '_');
  const trimmed = base.slice(0, 80);
  return trimmed.toLowerCase().endsWith('.apk') ? trimmed : `${trimmed || 'app'}.apk`;
}

function sanitizeSharedStorageFileName(name: string): string {
  const base = name.replace(/^.*[/\\]/, '').replace(/[^a-zA-Z0-9._+-]+/g, '_');
  return base.slice(0, 120) || 'upload.bin';
}

/** Select a public shared-storage directory that Android apps commonly index. */
export function sharedStoragePathForFile(fileName: string, mimeType = ''): string {
  const safeName = sanitizeSharedStorageFileName(fileName);
  const lowerName = safeName.toLowerCase();
  const mime = mimeType.toLowerCase();
  const isImage =
    mime.startsWith('image/') || /\.(avif|bmp|gif|heic|jpe?g|png|webp)$/.test(lowerName);
  const isVideo = mime.startsWith('video/') || /\.(3gp|m4v|mkv|mov|mp4|webm)$/.test(lowerName);
  const directory = isImage ? 'Pictures' : isVideo ? 'Movies' : 'Download';
  return `/sdcard/${directory}/${safeName}`;
}

export function shouldScanSharedStorageFile(fileName: string, mimeType = ''): boolean {
  const lowerName = fileName.toLowerCase();
  const mime = mimeType.toLowerCase();
  return (
    mime.startsWith('image/') ||
    mime.startsWith('video/') ||
    mime.startsWith('audio/') ||
    /\.(3gp|aac|avif|bmp|flac|gif|heic|jpe?g|m4a|m4v|mkv|mov|mp3|mp4|oga|ogg|png|wav|webm|webp)$/.test(
      lowerName,
    )
  );
}

export class AdbSession {
  private receiveBuffer = new Uint8Array(0);
  private nextLocalId = 1;
  private readonly streams = new Map<number, AdbStreamState>();
  private connected = createDeferred<void>();
  private failed: Error | null = null;
  private channel: RTCDataChannel | null = null;

  private protocolVersion = 0x01000000;
  private maxPayload = 4096;
  private delayedAck = false;
  private started = false;
  private sendChain: Promise<void> = Promise.resolve();
  private sendController = new AbortController();
  private readonly shellStreams = new Map<string, AdbStreamState>();
  private readonly onChannelClosed = () => this.fail(new Error('ADB channel closed'));

  private detachChannel(): void {
    this.channel?.removeEventListener('close', this.onChannelClosed);
    this.channel?.removeEventListener('error', this.onChannelClosed);
  }

  constructor(private readonly options: AdbSessionOptions) {}

  private sendFrame(frame: ArrayBuffer): Promise<void> {
    const controller = this.sendController;
    const send = this.sendChain.then(async () => {
      // Serialize whole ADB packets: control ACKs must not land between payload fragments.
      for (let offset = 0; offset < frame.byteLength; offset += DATA_CHANNEL_CHUNK_SIZE) {
        if (!this.channel) throw new Error('ADB channel is unavailable');
        await waitForDataChannelBuffer(this.channel, ADB_DEFAULT_TIMEOUT_MS, controller.signal);
        this.options.send(frame.slice(offset, offset + DATA_CHANNEL_CHUNK_SIZE));
      }
    });
    this.sendChain = send.catch((error) => {
      if (controller === this.sendController)
        this.fail(error instanceof Error ? error : new Error(String(error)));
    });
    return send;
  }

  private packet(
    command: number,
    arg0: number,
    arg1: number,
    payload: Uint8Array = new Uint8Array(0),
  ): ArrayBuffer {
    return encodeAdbPacket(command, arg0, arg1, payload, this.protocolVersion < ADB_VERSION);
  }

  reset(): void {
    this.detachChannel();
    this.sendController.abort(new Error('ADB session reset'));
    this.sendController = new AbortController();
    this.sendChain = Promise.resolve();
    this.started = false;
    this.protocolVersion = 0x01000000;
    this.maxPayload = 4096;
    this.delayedAck = false;
    this.shellStreams.clear();
    this.failed = new Error('ADB session reset');
    if (!this.connected.settled) {
      this.connected.reject(this.failed);
    }
    for (const stream of Array.from(this.streams.values())) {
      this.finishStream(stream, this.failed);
    }
    this.streams.clear();
    this.receiveBuffer = new Uint8Array(0);
    this.connected = createDeferred<void>();
    this.failed = null;
    this.channel = null;
    this.nextLocalId = 1;
  }

  feed(data: ArrayBuffer | ArrayBufferView): void {
    const incoming =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const combined = new Uint8Array(this.receiveBuffer.length + incoming.length);
    combined.set(this.receiveBuffer);
    combined.set(incoming, this.receiveBuffer.length);
    this.receiveBuffer = combined;

    while (this.receiveBuffer.length >= ADB_HEADER_SIZE) {
      const command = getU32LE(this.receiveBuffer, 0);
      const arg0 = getU32LE(this.receiveBuffer, 4);
      const arg1 = getU32LE(this.receiveBuffer, 8);
      const payloadLength = getU32LE(this.receiveBuffer, 12);
      const payloadChecksum = getU32LE(this.receiveBuffer, 16);
      const magic = getU32LE(this.receiveBuffer, 20);
      if (command !== (magic ^ 0xffffffff) >>> 0) {
        this.receiveBuffer = new Uint8Array(0);
        this.fail(new Error('Invalid ADB packet magic'));
        return;
      }
      if (payloadLength > ADB_MAX_PAYLOAD) {
        this.fail(new Error('ADB payload exceeds negotiated limit'));
        return;
      }
      if (this.receiveBuffer.length < ADB_HEADER_SIZE + payloadLength) {
        return;
      }
      const payload = this.receiveBuffer.slice(ADB_HEADER_SIZE, ADB_HEADER_SIZE + payloadLength);
      this.receiveBuffer = this.receiveBuffer.slice(ADB_HEADER_SIZE + payloadLength);
      const skipChecksum =
        command === ADB_COMMAND_CNXN ? arg0 >= ADB_VERSION : this.protocolVersion >= ADB_VERSION;
      if (!skipChecksum && computeAdbChecksum(payload) !== payloadChecksum) {
        this.fail(new Error('ADB payload checksum mismatch'));
        return;
      }
      this.handlePacket({ command, arg0, arg1, payload });
    }
  }

  async initialize(timeoutMs = ADB_DEFAULT_TIMEOUT_MS): Promise<void> {
    const channel = await this.options.waitForChannel(timeoutMs);
    if (channel !== this.channel) {
      this.detachChannel();
      this.channel = channel;
      channel.addEventListener('close', this.onChannelClosed);
      channel.addEventListener('error', this.onChannelClosed);
    }
    if (this.failed) throw this.failed;
    if (this.connected.settled) {
      await this.connected.promise;
      return;
    }
    if (!this.started) {
      this.started = true;
      const identity = new TextEncoder().encode('host::features=delayed_ack');
      await this.sendFrame(
        encodeAdbPacket(ADB_COMMAND_CNXN, ADB_VERSION, ADB_MAX_PAYLOAD, identity),
      );
    }
    await withTimeout(this.connected.promise, timeoutMs, 'Timed out initializing ADB over WebRTC');
  }

  async shell(command: string, timeoutMs = ADB_DEFAULT_TIMEOUT_MS): Promise<string> {
    const output = await this.exec(command, timeoutMs);
    return new TextDecoder().decode(output).trim();
  }

  async exec(command: string, timeoutMs = ADB_DEFAULT_TIMEOUT_MS): Promise<Uint8Array> {
    await this.initialize(timeoutMs);
    const stream = this.openStream();
    this.sendFrame(
      this.packet(
        ADB_COMMAND_OPEN,
        stream.localId,
        this.delayedAck ? ADB_RECEIVE_WINDOW : 0,
        new TextEncoder().encode(`exec:${command}\0`),
      ),
    );
    try {
      await withTimeout(
        stream.openDeferred.promise,
        timeoutMs,
        `Timed out opening ADB exec:${command}`,
      );
      await withTimeout(
        stream.closeDeferred.promise,
        timeoutMs,
        `Timed out waiting for ADB command: ${command}`,
      );
      return concatUint8Arrays(stream.output);
    } finally {
      this.streams.delete(stream.localId);
    }
  }

  async shellOpen(timeoutMs = ADB_DEFAULT_TIMEOUT_MS): Promise<{ shellId: string }> {
    await this.initialize(timeoutMs);
    const stream = this.openStream();
    const shellId = `adb-shell-${stream.localId}-${Date.now()}`;
    stream.shellId = shellId;
    this.shellStreams.set(shellId, stream);
    await this.sendFrame(
      this.packet(
        ADB_COMMAND_OPEN,
        stream.localId,
        this.delayedAck ? ADB_RECEIVE_WINDOW : 0,
        new TextEncoder().encode('shell:\0'),
      ),
    );
    try {
      await withTimeout(stream.openDeferred.promise, timeoutMs, 'Timed out opening ADB shell');
      return { shellId };
    } catch (error) {
      this.finishStream(stream);
      this.streams.delete(stream.localId);
      throw error;
    }
  }

  async shellWrite(
    shellId: string,
    bytes: Uint8Array,
    timeoutMs = ADB_DEFAULT_TIMEOUT_MS,
  ): Promise<{ byteLength: number }> {
    const stream = this.shellStreams.get(shellId);
    if (!stream) throw new Error(`Unknown ADB shell ${shellId}`);
    await this.writeStream(stream, bytes, timeoutMs);
    return { byteLength: bytes.byteLength };
  }

  async shellRead(
    shellId: string,
    timeoutMs = 1000,
  ): Promise<{ output: Uint8Array; text: string; closed: boolean }> {
    const stream = this.shellStreams.get(shellId);
    if (!stream) throw new Error(`Unknown ADB shell ${shellId}`);
    if (!stream.output.length && !stream.closed && timeoutMs > 0) {
      const waiter = createDeferred<void>();
      stream.outputWaiters.push(waiter);
      try {
        await withTimeout(waiter.promise, timeoutMs, 'Shell read idle');
      } catch (error) {
        if (this.failed) throw this.failed;
      } finally {
        stream.outputWaiters = stream.outputWaiters.filter((value) => value !== waiter);
      }
    }
    const output = concatUint8Arrays(stream.output);
    stream.output = [];
    return { output, text: new TextDecoder().decode(output), closed: stream.closed };
  }

  async shellClose(shellId: string): Promise<{ closed: boolean }> {
    const stream = this.shellStreams.get(shellId);
    if (stream) {
      if (!stream.closed && stream.remoteId)
        await this.sendFrame(this.packet(ADB_COMMAND_CLSE, stream.localId, stream.remoteId));
      this.finishStream(stream);
      this.streams.delete(stream.localId);
    }
    return { closed: true };
  }

  /**
   * Binary ADB SYNC push — max chunk size + bufferedAmount backpressure.
   */
  async pushFile(
    data: Uint8Array,
    remotePath: string,
    options?: {
      mode?: number;
      timeoutMs?: number;
      onProgress?: (progress: AdbPushProgress) => void;
    },
  ): Promise<void> {
    const timeoutMs =
      options?.timeoutMs ?? Math.max(ADB_DEFAULT_TIMEOUT_MS, 15_000 + data.byteLength / 50);
    const mode = options?.mode ?? 0o644;
    await this.initialize(timeoutMs);
    const stream = this.openStream();
    this.sendFrame(
      this.packet(
        ADB_COMMAND_OPEN,
        stream.localId,
        this.delayedAck ? ADB_RECEIVE_WINDOW : 0,
        new TextEncoder().encode('sync:\0'),
      ),
    );
    try {
      await withTimeout(stream.openDeferred.promise, timeoutMs, 'Timed out opening ADB sync:');
      if (!stream.remoteId) {
        throw new Error('ADB sync stream has no remote id');
      }

      const pathWithMode = new TextEncoder().encode(`${remotePath},${mode}`);
      await this.writeStream(stream, encodeSyncRequest('SEND', pathWithMode), timeoutMs);

      let sent = 0;
      const total = data.byteLength;
      options?.onProgress?.({ sent: 0, total });

      // ADB payloads carry several independent SYNC DATA records. The DATA limit
      // remains 64 KiB; the enclosing ADB packet uses the peer's negotiated limit.
      const dataSize = Math.min(ADB_SYNC_MAX_DATA, this.maxPayload - 8);
      for (let offset = 0; offset < total; ) {
        const records: Uint8Array[] = [];
        let length = 0;
        while (offset < total && length + 8 < this.maxPayload) {
          const end = Math.min(offset + dataSize, total, offset + this.maxPayload - length - 8);
          const record = encodeSyncRequest('DATA', data.subarray(offset, end));
          records.push(record);
          length += record.byteLength;
          offset = end;
        }
        await this.writeStream(stream, concatUint8Arrays(records), timeoutMs);
        sent = offset;
        options?.onProgress?.({ sent, total });
      }

      const mtime = Math.floor(Date.now() / 1000) >>> 0;
      await this.writeStream(stream, encodeSyncRequestLength('DONE', mtime), timeoutMs);

      const status = await this.readSyncStatus(stream, timeoutMs);
      if (status.id !== 'OKAY') {
        throw new Error(status.message || `ADB sync push failed (${status.id})`);
      }

      await this.writeStream(stream, encodeSyncRequestLength('QUIT', 0), timeoutMs);
    } finally {
      if (stream.remoteId && !stream.closed) {
        this.sendFrame(this.packet(ADB_COMMAND_CLSE, stream.localId, stream.remoteId));
      }
      this.finishStream(stream);
      this.streams.delete(stream.localId);
    }
  }

  /** Binary ADB SYNC pull from the Android device. */
  async pullFile(
    remotePath: string,
    options?: {
      timeoutMs?: number;
      onProgress?: (progress: AdbPushProgress) => void;
    },
  ): Promise<Uint8Array> {
    const timeoutMs = options?.timeoutMs ?? ADB_DEFAULT_TIMEOUT_MS;
    await this.initialize(timeoutMs);
    const stream = this.openStream();
    this.sendFrame(
      this.packet(
        ADB_COMMAND_OPEN,
        stream.localId,
        this.delayedAck ? ADB_RECEIVE_WINDOW : 0,
        new TextEncoder().encode('sync:\0'),
      ),
    );
    try {
      await withTimeout(stream.openDeferred.promise, timeoutMs, 'Timed out opening ADB sync:');
      if (!stream.remoteId) {
        throw new Error('ADB sync stream has no remote id');
      }

      const path = new TextEncoder().encode(remotePath);
      await this.writeStream(stream, encodeSyncRequest('RECV', path), timeoutMs);

      const chunks: Uint8Array[] = [];
      let received = 0;
      let frameBuffer: Uint8Array = new Uint8Array(0);
      options?.onProgress?.({ sent: 0, total: 0 });

      while (true) {
        const frame = await this.readSyncFrame(stream, frameBuffer, timeoutMs);
        frameBuffer = frame.remaining;
        if (frame.id === 'DATA') {
          chunks.push(frame.payload);
          received += frame.payload.byteLength;
          options?.onProgress?.({ sent: received, total: 0 });
          continue;
        }
        if (frame.id === 'DONE') {
          break;
        }
        if (frame.id === 'FAIL') {
          throw new Error(new TextDecoder().decode(frame.payload) || 'ADB sync pull failed');
        }
        throw new Error(`Unexpected ADB sync pull response: ${frame.id}`);
      }

      await this.writeStream(stream, encodeSyncRequestLength('QUIT', 0), timeoutMs);
      options?.onProgress?.({ sent: received, total: received });
      return concatUint8Arrays(chunks);
    } finally {
      if (stream.remoteId && !stream.closed) {
        this.sendFrame(this.packet(ADB_COMMAND_CLSE, stream.localId, stream.remoteId));
      }
      this.finishStream(stream);
      this.streams.delete(stream.localId);
    }
  }

  async installApk(
    file: File | Blob | Uint8Array,
    options?: {
      fileName?: string;
      timeoutMs?: number;
      onProgress?: (progress: AdbPushProgress & { phase: 'push' | 'install' }) => void;
    },
  ): Promise<{ remotePath: string; output: string }> {
    const fileName = sanitizeRemoteFileName(
      options?.fileName ?? (file instanceof File ? file.name : 'app.apk'),
    );
    const bytes = file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer());
    const remotePath = `/data/local/tmp/telephort-${Date.now()}-${fileName}`;
    const timeoutMs =
      options?.timeoutMs ?? Math.max(60_000, 20_000 + Math.ceil(bytes.byteLength / 25));

    try {
      await this.pushFile(bytes, remotePath, {
        mode: 0o644,
        timeoutMs,
        onProgress: (progress) => options?.onProgress?.({ ...progress, phase: 'push' }),
      });
      options?.onProgress?.({ sent: bytes.byteLength, total: bytes.byteLength, phase: 'install' });
      const output = await this.runInstallCommand(
        `pm install -r -t ${shellEscape(remotePath)}`,
        timeoutMs,
      );
      if (!/success/i.test(output)) {
        throw new Error(output || 'pm install failed');
      }
      return { remotePath, output };
    } finally {
      await this.shell(`rm -f ${shellEscape(remotePath)}`, 15_000).catch(() => undefined);
    }
  }

  async installSplitApks(
    apks: Uint8Array[],
    options?: {
      timeoutMs?: number;
      onProgress?: (progress: AdbPushProgress & { phase: 'push' | 'install' }) => void;
    },
  ): Promise<{ output: string }> {
    if (!apks.length || apks.length > 64) throw new Error('Invalid split APK set');
    const total = apks.reduce((sum, apk) => sum + apk.byteLength, 0);
    if (!total || total > 512 * 1024 * 1024) throw new Error('Split APKs exceed 512 MB');
    const timeout = options?.timeoutMs ?? 15 * 60 * 1000;
    const created = await this.shell(`pm install-create -r -t -S ${total}`, timeout);
    const sessionId = /Success: created install session \[(\d+)\]/.exec(created)?.[1];
    if (!sessionId) throw new Error(created || 'Cannot create package install session');
    let committed = false;
    let sent = 0;
    try {
      for (let index = 0; index < apks.length; index++) {
        const apk = apks[index];
        const path = `/data/local/tmp/telephort-split-${sessionId}-${index}.apk`;
        try {
          await this.pushFile(apk, path, {
            mode: 0o644,
            timeoutMs: timeout,
            onProgress: (progress) =>
              options?.onProgress?.({ sent: sent + progress.sent, total, phase: 'push' }),
          });
          const output = await this.shell(
            `pm install-write -S ${apk.byteLength} ${sessionId} split${index} ${shellEscape(path)}`,
            timeout,
          );
          if (!/^Success/m.test(output)) throw new Error(output || 'Cannot stage split APK');
          sent += apk.byteLength;
        } finally {
          await this.shell(`rm -f ${shellEscape(path)}`, 15_000).catch(() => undefined);
        }
      }
      options?.onProgress?.({ sent: total, total, phase: 'install' });
      const output = await this.runInstallCommand(`pm install-commit ${sessionId}`, timeout);
      if (!/^Success/m.test(output)) throw new Error(output || 'Cannot commit split APKs');
      committed = true;
      return { output };
    } finally {
      if (!committed)
        await this.shell(`pm install-abandon ${sessionId}`, 15_000).catch(() => undefined);
    }
  }

  private async runInstallCommand(command: string, timeoutMs: number): Promise<string> {
    // Keep the lock inode: unlinking it would let concurrent installers lock different files.
    // Journal before disabling so a later install can recover after SIGKILL or VM shutdown.
    const script = [
      'lock=/data/local/tmp/telephort-install-verification.flock',
      'state=/data/local/tmp/telephort-install-verification.state',
      'umask 077',
      'if ! command -v flock >/dev/null; then echo TELEPHORT_INSTALL_LOCK_UNAVAILABLE; exit 1; fi',
      'exec 9>>"$lock"',
      // mksh marks persistent descriptors close-on-exec; explicitly inherit the lock FD.
      'if ! flock -xn 9 9>&9; then echo TELEPHORT_INSTALL_BUSY; exit 1; fi',
      'setting=verifier_verify_adb_installs',
      'original=',
      'restore() {',
      '  if [ -n "$original" ]; then',
      '    if [ "$original" = null ]; then settings delete global "$setting" >/dev/null || return 1;',
      '    else settings put global "$setting" "$original" >/dev/null || return 1; fi',
      '    [ "$(settings get global "$setting")" = "$original" ] || return 1',
      '    rm -f "$state" || return 1',
      '    sync || return 1',
      '  fi',
      '}',
      'if [ -e "$state" ]; then',
      '  original=$(cat "$state")',
      '  case "$original" in 0|1|null) ;; *) echo TELEPHORT_VERIFICATION_RECOVERY_FAILED; exit 1 ;; esac',
      '  if ! restore; then echo TELEPHORT_VERIFICATION_RESTORE_FAILED; exit 1; fi',
      '  original=',
      'fi',
      "trap 'restore || echo TELEPHORT_VERIFICATION_RESTORE_FAILED' EXIT",
      "trap 'exit 130' HUP INT TERM",
      'original=$(settings get global "$setting")',
      'case "$original" in 0|1|null) ;; *) original=; echo TELEPHORT_VERIFICATION_READ_FAILED; exit 1 ;; esac',
      'if ! printf "%s\\n" "$original" >"$state.tmp" || ! mv "$state.tmp" "$state" || ! sync; then echo TELEPHORT_VERIFICATION_JOURNAL_FAILED; exit 1; fi',
      'settings put global "$setting" 0 >/dev/null',
      'if [ "$(settings get global "$setting")" != 0 ]; then echo TELEPHORT_VERIFICATION_DISABLE_FAILED; exit 1; fi',
      `${command} 9>&9`,
    ].join('\n');
    const output = await this.shell(script, timeoutMs);
    if (output.includes('TELEPHORT_VERIFICATION_RESTORE_FAILED'))
      throw new Error(
        'Installation finished, but ADB verification could not be restored. Check the device security settings.',
      );
    if (output.includes('TELEPHORT_INSTALL_BUSY'))
      throw new Error(
        'Another APK installation is committing on this device. Retry after it finishes.',
      );
    if (output.includes('TELEPHORT_INSTALL_LOCK_UNAVAILABLE'))
      throw new Error(
        'This device needs flock for safe APK installation. Verification was not changed.',
      );
    if (/TELEPHORT_VERIFICATION_(RECOVERY|JOURNAL)_FAILED/.test(output))
      throw new Error(
        'Cannot safely recover or save the ADB verification setting. Installation was not started.',
      );
    if (/TELEPHORT_VERIFICATION_(READ|DISABLE)_FAILED/.test(output))
      throw new Error(
        'Cannot temporarily disable ADB install verification. Check device permissions and policy.',
      );
    return output;
  }

  private openStream(): AdbStreamState {
    const localId = this.nextLocalId++;
    const stream: AdbStreamState = {
      localId,
      sendCredit: 0,
      writeChain: Promise.resolve(),
      output: [],
      readLeftover: new Uint8Array(0),
      outputWaiters: [],
      writeOkayWaiters: [],
      openDeferred: createDeferred<void>(),
      closeDeferred: createDeferred<void>(),
      closed: false,
    };
    this.streams.set(localId, stream);
    return stream;
  }

  private writeStream(
    stream: AdbStreamState,
    payload: Uint8Array,
    timeoutMs: number,
  ): Promise<void> {
    const writing = stream.writeChain.then(async () => {
      for (let offset = 0; offset < payload.length; offset += this.maxPayload) {
        if (stream.closed || !stream.remoteId)
          throw this.failed ?? new Error('ADB stream is not writable');
        const chunk = payload.subarray(offset, offset + this.maxPayload);
        if (this.delayedAck) {
          while (stream.sendCredit <= 0) {
            const credit = createDeferred<void>();
            stream.writeOkayWaiters.push(credit);
            try {
              await withTimeout(
                credit.promise,
                timeoutMs,
                'Timed out waiting for ADB write credit',
              );
            } finally {
              stream.writeOkayWaiters = stream.writeOkayWaiters.filter(
                (waiter) => waiter !== credit,
              );
            }
            if (stream.closed) throw this.failed ?? new Error('ADB stream closed');
          }
          stream.sendCredit -= chunk.byteLength;
          await this.sendFrame(
            this.packet(ADB_COMMAND_WRTE, stream.localId, stream.remoteId, chunk),
          );
        } else {
          const okay = createDeferred<void>();
          stream.writeOkayWaiters.push(okay);
          try {
            await this.sendFrame(
              this.packet(ADB_COMMAND_WRTE, stream.localId, stream.remoteId, chunk),
            );
            await withTimeout(okay.promise, timeoutMs, 'Timed out waiting for ADB OKAY');
          } catch (error) {
            // Legacy ACKs have no sequence number; another write cannot safely
            // proceed while the previous write's acknowledgement is outstanding.
            if (!stream.closed) {
              this.sendFrame(this.packet(ADB_COMMAND_CLSE, stream.localId, stream.remoteId));
              this.finishStream(stream, error instanceof Error ? error : new Error(String(error)));
            }
            throw error;
          }
        }
      }
    });
    stream.writeChain = writing.catch(() => undefined);
    return writing;
  }

  private async readSyncStatus(
    stream: AdbStreamState,
    timeoutMs: number,
  ): Promise<{ id: string; message: string }> {
    const started = Date.now();
    let buffer: Uint8Array = new Uint8Array(0);
    while (Date.now() - started < timeoutMs) {
      if (buffer.length < 8) {
        const more = await this.readStreamBytes(
          stream,
          8 - buffer.length,
          timeoutMs - (Date.now() - started),
        );
        buffer = concatUint8Arrays([buffer, more]);
      }
      if (buffer.length < 8) {
        continue;
      }
      const id = new TextDecoder().decode(buffer.subarray(0, 4));
      const length = getU32LE(buffer, 4);
      if (buffer.length < 8 + length) {
        const more = await this.readStreamBytes(
          stream,
          8 + length - buffer.length,
          timeoutMs - (Date.now() - started),
        );
        buffer = concatUint8Arrays([buffer, more]);
        continue;
      }
      const message = new TextDecoder().decode(buffer.subarray(8, 8 + length));
      return { id, message };
    }
    throw new Error('Timed out reading ADB sync status');
  }

  private async readSyncFrame(
    stream: AdbStreamState,
    existing: Uint8Array,
    timeoutMs: number,
  ): Promise<{ id: string; payload: Uint8Array; remaining: Uint8Array }> {
    let buffer = existing;
    while (buffer.byteLength < 8) {
      const more = await this.readStreamBytes(stream, 8 - buffer.byteLength, timeoutMs);
      if (more.byteLength === 0) {
        throw new Error('ADB sync stream closed while reading response');
      }
      buffer = concatUint8Arrays([buffer, more]);
    }

    const id = new TextDecoder().decode(buffer.subarray(0, 4));
    const length = getU32LE(buffer, 4);
    if (length > ADB_SYNC_MAX_RECV_DATA) {
      throw new Error(`ADB sync response is too large: ${length} bytes`);
    }
    while (buffer.byteLength < 8 + length) {
      const more = await this.readStreamBytes(stream, 8 + length - buffer.byteLength, timeoutMs);
      if (more.byteLength === 0) {
        throw new Error('ADB sync stream closed while reading response payload');
      }
      buffer = concatUint8Arrays([buffer, more]);
    }
    return {
      id,
      payload: buffer.slice(8, 8 + length),
      remaining: buffer.slice(8 + length),
    };
  }

  private async readStreamBytes(
    stream: AdbStreamState,
    minBytes: number,
    timeoutMs: number,
  ): Promise<Uint8Array> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (concatUint8Arrays(stream.output).byteLength < minBytes && !stream.closed) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        break;
      }
      const waiter = createDeferred<void>();
      stream.outputWaiters.push(waiter);
      try {
        await withTimeout(
          Promise.race([waiter.promise, stream.closeDeferred.promise.catch(() => undefined)]),
          remaining,
          'Timed out reading ADB stream',
        );
      } finally {
        stream.outputWaiters = stream.outputWaiters.filter((value) => value !== waiter);
      }
    }
    const all = concatUint8Arrays(stream.output);
    stream.output = [];
    if (!all.length && stream.closed)
      throw this.failed ?? new Error('ADB stream closed while reading');
    return all;
  }

  private handlePacket(packet: AdbPacket): void {
    if (packet.command === ADB_COMMAND_CNXN) {
      if (packet.arg1 < 1024) {
        this.fail(new Error('Invalid ADB max payload'));
        return;
      }
      this.protocolVersion = Math.min(packet.arg0, ADB_VERSION);
      this.maxPayload = Math.min(packet.arg1, ADB_MAX_PAYLOAD);
      const features =
        new TextDecoder()
          .decode(packet.payload)
          .replace(/\0.*$/s, '')
          .split('features=')[1]
          ?.split(';')[0]
          ?.split(',') ?? [];
      this.delayedAck = features.includes('delayed_ack');
      if (!this.connected.settled) {
        this.connected.resolve();
      }
      return;
    }
    if (packet.command === ADB_COMMAND_OKAY) {
      const stream = this.streams.get(packet.arg1);
      if (!stream) {
        return;
      }
      if (!stream.remoteId) {
        stream.remoteId = packet.arg0;
      }
      if (
        (this.delayedAck && packet.payload.length !== 4) ||
        (!this.delayedAck && packet.payload.length !== 0)
      ) {
        this.fail(new Error('Invalid ADB OKAY credit'));
        return;
      }
      if (this.delayedAck)
        stream.sendCredit += new DataView(
          packet.payload.buffer,
          packet.payload.byteOffset,
          4,
        ).getInt32(0, true);
      if (!stream.openDeferred.settled) {
        stream.openDeferred.resolve();
      }
      const waiter = stream.writeOkayWaiters.shift();
      waiter?.resolve();
      return;
    }
    if (packet.command === ADB_COMMAND_WRTE) {
      const stream = this.streams.get(packet.arg1);
      if (!stream) {
        return;
      }
      if (!stream.remoteId) {
        stream.remoteId = packet.arg0;
      }
      stream.output.push(packet.payload.slice());
      for (const waiter of stream.outputWaiters) {
        if (!waiter.settled) {
          waiter.resolve();
        }
      }
      stream.outputWaiters = [];
      this.sendFrame(
        this.packet(
          ADB_COMMAND_OKAY,
          stream.localId,
          stream.remoteId,
          this.delayedAck ? encodeCredit(packet.payload.length) : new Uint8Array(0),
        ),
      );
      return;
    }
    if (packet.command === ADB_COMMAND_CLSE) {
      const stream = this.streams.get(packet.arg1);
      if (!stream) {
        return;
      }
      if (!stream.remoteId) {
        stream.remoteId = packet.arg0;
      }
      if (!stream.closed && stream.remoteId) {
        this.sendFrame(this.packet(ADB_COMMAND_CLSE, stream.localId, stream.remoteId));
      }
      this.finishStream(stream);
    }
  }

  private finishStream(stream: AdbStreamState, error?: Error): void {
    stream.closed = true;
    this.streams.delete(stream.localId);
    if (stream.shellId) this.shellStreams.delete(stream.shellId);
    if (!stream.openDeferred.settled) {
      if (error || !stream.remoteId) {
        stream.openDeferred.reject(error ?? new Error('ADB stream closed before opening'));
      } else {
        stream.openDeferred.resolve();
      }
    }
    if (!stream.closeDeferred.settled) {
      if (error) {
        stream.closeDeferred.reject(error);
      } else {
        stream.closeDeferred.resolve();
      }
    }
    for (const waiter of stream.writeOkayWaiters) {
      if (!waiter.settled) {
        waiter.reject(error ?? new Error('ADB stream closed'));
      }
    }
    stream.writeOkayWaiters = [];
    for (const waiter of stream.outputWaiters) {
      if (!waiter.settled) {
        if (error) {
          waiter.reject(error);
        } else {
          waiter.resolve();
        }
      }
    }
    stream.outputWaiters = [];
  }

  private fail(error: Error): void {
    if (this.failed) return;
    this.failed = error;
    this.sendController.abort(error);
    if (!this.connected.settled) {
      this.connected.reject(error);
    }
    for (const stream of Array.from(this.streams.values())) {
      this.finishStream(stream, error);
    }
    this.streams.clear();
  }
}
