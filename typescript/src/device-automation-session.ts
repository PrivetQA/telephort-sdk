import { AdbSession, type AdbPushProgress } from './adb-session.js';
import { uploadCameraFileOverChannel } from './data-channel-transfer.js';
import { AutomationTransportEndpoint } from './automation-transport.js';
import { TelephortAutomationError } from './errors.js';
import type {
  A11yFindResult,
  A11yTreeResult,
  AutomationEvent,
  ClipboardItem,
  DeviceAutomationSessionOptions,
  DisplayInfo,
  SignalingEnvelope,
  WebSocketLike,
} from './types.js';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
  settled: boolean;
};

type PendingAutomationRequest = {
  target: string;
  deferred: Deferred<Record<string, unknown>>;
  timer: ReturnType<typeof setTimeout>;
  idleMs: number;
  onIdleTimeout: () => void;
};

type PendingIceCandidate = {
  candidate: string;
  sdpMid?: string;
  sdpMLineIndex?: number;
};

type AutomationResponseEnvelope = {
  type: 'res';
  target?: string;
  data?: {
    ok?: boolean;
    result?: Record<string, unknown>;
    code?: string;
    message?: string;
  };
};

type AutomationEventEnvelope = {
  type: 'evt';
  target: string;
  data?: Record<string, unknown>;
};

type CameraPendingResponse = {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  parser?: (view: DataView, offset: number) => unknown;
};

export type AdbShellReadResult = {
  output: Uint8Array;
  text: string;
  closed: boolean;
};

export type CameraControlUploadProgress = {
  sent: number;
  total: number;
};

const CONNECT_MESSAGE_TYPE = 'connect';
const FORWARD_MESSAGE_TYPE = 'forward';
const CONFIG_MESSAGE_TYPE = 'config';
const DEVICE_INFO_MESSAGE_TYPE = 'device_info';
const DEVICE_MESSAGE_TYPE = 'device_msg';
const INPUT_CHANNEL_LABEL = 'input-channel';
const AUTOMATION_CHANNEL_LABEL = 'automation-channel';
const ADB_CHANNEL_LABEL = 'adb-channel';
const CAMERA_CONTROL_CHANNEL_LABEL = 'camera-control-channel';
const DEFAULT_CONNECTION_TIMEOUT_MS = 20_000;
const AUTOMATION_IDLE_TIMEOUT_MS = 30_000;
const ADB_DEFAULT_TIMEOUT_MS = 15_000;
const CAMERA_CONTROL_KIND_COMMAND = 0x01;
const CAMERA_CONTROL_KIND_RESPONSE = 0x02;
const CAMERA_CONTROL_CMD_SET_VIDEO_SOURCE = 0x01;
const CAMERA_CONTROL_CMD_DOWNLOAD_FILE_URL = 0x02;
const CAMERA_CONTROL_CMD_DOWNLOAD_FILE_CHUNK = 0x03;
const CAMERA_CONTROL_CMD_LIST_FILES = 0x04;
const CAMERA_CONTROL_CMD_DELETE_FILES = 0x05;
const CAMERA_CONTROL_RESP_OK = 0x80;
const CAMERA_CONTROL_RESP_ERROR = 0x81;
const CAMERA_CONTROL_RESP_CHUNK_OK = 0x82;
const CAMERA_CONTROL_RESP_CHUNK_ERROR = 0x83;
const CAMERA_CONTROL_VIDEO_SOURCE_WEBRTC = 0;
const CAMERA_CONTROL_VIDEO_SOURCE_FILE = 1;
const OUTBOUND_CHANNELS = [
  INPUT_CHANNEL_LABEL,
  AUTOMATION_CHANNEL_LABEL,
  'sensors-channel',
  'location-channel',
  'kml-locations-channel',
  'gpx-locations-channel',
  'bluetooth-channel',
  ADB_CHANNEL_LABEL,
  'camera-data-channel',
  'lights-channel',
] as const;

export class DeviceAutomationSession {
  private readonly timeoutMs: number;
  private readonly transport: AutomationTransportEndpoint;
  private readonly channelOpenDeferred = new Map<string, Deferred<void>>();
  private readonly requiredChannelOpen = createDeferred<void>();
  private readonly peerConnected = createDeferred<void>();
  private readonly configReceived = createDeferred<void>();
  private readonly terminated = createDeferred<never>();
  private readonly primaryDisplayReady = createDeferred<DisplayInfo>();
  private readonly outboundChannels = new Map<string, RTCDataChannel>();
  private readonly inboundChannels = new Map<string, RTCDataChannel>();
  private readonly openChannelLabels = new Set<string>();
  private readonly pendingAutomationRequests = new Map<number, PendingAutomationRequest>();
  private readonly pendingIceCandidates: PendingIceCandidate[] = [];
  private readonly automationEventListeners = new Set<(event: AutomationEvent) => void>();
  private readonly channelMessageListeners = new Map<string, Set<(message: unknown) => void>>();
  private readonly adbSession = new AdbSession({
    send: frame => this.sendAdbFrame(frame),
    waitForChannel: timeoutMs => this.waitForDataChannel(ADB_CHANNEL_LABEL, timeoutMs),
  });
  private readonly pendingCameraResponses = new Map<string | number, CameraPendingResponse>();

  private ws: WebSocketLike | null = null;
  private pc: RTCPeerConnection | null = null;
  private allowIceCandidates = false;
  private closed = false;
  private nextRequestId = 1;
  private nextCameraMsgId = 1;
  private lastDeviceInfo?: Record<string, unknown>;
  private primaryDisplay?: DisplayInfo;

  readonly clipboard = {
    setText: (text: string, options?: { label?: string; pkg?: string; sensitive?: boolean; timeoutMs?: number }) =>
      this.sendAutomationRequest('clipboard.set', {
        label: options?.label,
        pkg: options?.pkg,
        sensitive: options?.sensitive,
        items: [{ text }],
      }, options?.timeoutMs),
    setItems: (items: ClipboardItem[], options?: { label?: string; pkg?: string; sensitive?: boolean; timeoutMs?: number }) =>
      this.sendAutomationRequest('clipboard.set', {
        label: options?.label,
        pkg: options?.pkg,
        sensitive: options?.sensitive,
        items,
      }, options?.timeoutMs),
    get: (options?: { preferredMimeTypes?: string[]; timeoutMs?: number }) =>
      this.sendAutomationRequest('clipboard.get', {
        preferredMimeTypes: options?.preferredMimeTypes,
      }, options?.timeoutMs),
  };

  readonly accessibility = {
    tree: (args?: Record<string, unknown>, timeoutMs?: number) =>
      this.sendAutomationRequest('a11y.tree', args, timeoutMs) as Promise<A11yTreeResult>,
    find: (args: Record<string, unknown>, timeoutMs?: number) =>
      this.sendAutomationRequest('a11y.find', args, timeoutMs) as Promise<A11yFindResult>,
    subscribe: (args?: Record<string, unknown>, timeoutMs?: number) =>
      this.sendAutomationRequest('a11y.subscribe', args, timeoutMs),
  };

  readonly actions = {
    tap: (args: { x: number; y: number; display?: string; durationMs?: number }, timeoutMs?: number) =>
      this.sendAutomationRequest('input.tap', args, timeoutMs),
    inputText: (text: string, args?: { delayMs?: number; timeoutMs?: number }) =>
      this.sendAutomationRequest('input.text', { text, delayMs: args?.delayMs }, args?.timeoutMs),
    scroll: (args: { x?: number; y?: number; dx?: number; dy?: number; direction?: string; amount?: number }, timeoutMs?: number) =>
      this.sendAutomationRequest('input.scroll', args, timeoutMs),
    key: (args: { keyCode?: number; key?: string; action?: 'down' | 'up' | 'press' }, timeoutMs?: number) =>
      this.sendAutomationRequest('input.key', args, timeoutMs),
    raw: (op: string, args?: Record<string, unknown>, timeoutMs?: number) =>
      this.sendAutomationRequest(op, args, timeoutMs),
  };

  readonly adb = {
    initialize: (timeoutMs?: number) => this.initializeAdb(timeoutMs),
    exec: (command: string, timeoutMs?: number) => this.adbExec(command, timeoutMs),
    shell: (command: string, timeoutMs?: number) => this.adbShell(command, timeoutMs),
    pushFile: (data: Uint8Array | ArrayBuffer | ArrayBufferView, remotePath: string, options?: { mode?: string; timeoutMs?: number; onProgress?: (progress: AdbPushProgress) => void }) =>
      this.adbPushFile(data, remotePath, options),
    shellOpen: (timeoutMs?: number) => this.adbShellOpen(timeoutMs),
    shellWrite: (shellId: string, input: string | Uint8Array | ArrayBuffer | ArrayBufferView, timeoutMs?: number) =>
      this.adbShellWrite(shellId, input, timeoutMs),
    shellRead: (shellId: string, timeoutMs?: number) => this.adbShellRead(shellId, timeoutMs),
    shellClose: (shellId: string) => this.adbShellClose(shellId),
    captureScreenshotPng: (timeoutMs?: number) => this.captureScreenshotPng(timeoutMs),
  };

  readonly camera = {
    setVideoSource: (source: 'webrtc' | 'file', filename?: string) => this.setCameraVideoSource(source, filename),
    downloadFileUrl: (args: { url: string; filename: string }) => this.downloadCameraFileFromUrl(args),
    uploadFile: (
      data: Uint8Array | ArrayBuffer | ArrayBufferView,
      filename: string,
      options?: { chunkSize?: number; onProgress?: (progress: CameraControlUploadProgress) => void },
    ) => this.uploadCameraFile(data, filename, options),
    listFiles: () => this.listCameraFiles(),
    deleteFiles: (filenames: string[]) => this.deleteCameraFiles(filenames),
  };

  constructor(private readonly options: DeviceAutomationSessionOptions) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS;
    for (const label of this.options.rawAdb ? [ADB_CHANNEL_LABEL] : OUTBOUND_CHANNELS) {
      this.channelOpenDeferred.set(label, createDeferred<void>());
    }
    this.transport = new AutomationTransportEndpoint(
      (buffer) => this.sendAutomationFrame(buffer),
      (msgId, payload) => this.handleAutomationPayload(msgId, payload),
      (code, message, msgId) => this.handleAutomationPeerError(code, message, msgId),
      (msgId) => this.handleAutomationProgress(msgId),
    );
  }

  get deviceId(): string {
    return this.options.deviceId;
  }

  get deviceInfo(): Record<string, unknown> | undefined {
    return this.lastDeviceInfo;
  }

  getOpenChannelLabels(): string[] {
    return Array.from(this.openChannelLabels.values()).sort();
  }

  isConnected(): boolean {
    return !this.closed && this.pc?.connectionState === 'connected';
  }

  onAutomationEvent(listener: (event: AutomationEvent) => void): () => void {
    this.automationEventListeners.add(listener);
    return () => this.automationEventListeners.delete(listener);
  }

  onDataChannelMessage(label: string, listener: (message: unknown) => void): () => void {
    let listeners = this.channelMessageListeners.get(label);
    if (!listeners) {
      listeners = new Set();
      this.channelMessageListeners.set(label, listeners);
    }
    listeners.add(listener);
    return () => listeners?.delete(listener);
  }

  async connect(): Promise<void> {
    if (this.closed) {
      throw new Error('Cannot connect a closed automation session');
    }
    const timeout = setTimeout(() => this.fail(new Error(`Timed out connecting to device ${this.options.deviceId}`)), this.timeoutMs);
    try {
      const RTCPeerConnectionCtor = this.resolveRTCPeerConnection();
      this.pc = new RTCPeerConnectionCtor({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
      this.pc.onicecandidate = (event) => {
        if (!event.candidate || !this.ws || !this.allowIceCandidates) {
          return;
        }
        this.sendSignaling({
          message_type: FORWARD_MESSAGE_TYPE,
          payload: {
            type: 'ice-candidate',
            candidate: {
              candidate: event.candidate.candidate,
              sdpMid: event.candidate.sdpMid ?? undefined,
              sdpMLineIndex: event.candidate.sdpMLineIndex ?? undefined,
            },
          },
        });
      };
      this.pc.onconnectionstatechange = () => {
        const state = this.pc?.connectionState;
        if (state === 'connected' && !this.peerConnected.settled) {
          this.peerConnected.resolve();
        } else if ((state === 'failed' || state === 'disconnected' || state === 'closed') && !this.closed) {
          this.fail(new Error(`Device peer connection ${state ?? 'unknown'}`));
        }
      };
      this.pc.ondatachannel = (event) => this.attachChannel(event.channel, false);
      this.pc.ontrack = (event) => this.handleTrack(event);
      this.createOutboundChannels();
      await Promise.race([this.connectWebSocket(), this.terminated.promise]);
      await Promise.race([this.configReceived.promise, this.terminated.promise]);
      await Promise.race([Promise.all([this.peerConnected.promise, this.requiredChannelOpen.promise]), this.terminated.promise]);
    } catch (error) {
      this.close(error instanceof Error ? error : new Error(String(error)));
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async waitForAutomationChannel(timeoutMs = 10_000): Promise<void> {
    if (this.openChannelLabels.has(AUTOMATION_CHANNEL_LABEL)) {
      return;
    }
    await this.waitForChannel(AUTOMATION_CHANNEL_LABEL, timeoutMs);
  }

  async waitForDataChannel(label: string, timeoutMs = 10_000): Promise<RTCDataChannel> {
    if (!this.openChannelLabels.has(label)) {
      await this.waitForChannel(label, timeoutMs);
    }
    const channel = this.outboundChannels.get(label) ?? this.inboundChannels.get(label);
    if (!channel || channel.readyState !== 'open') {
      throw new Error(`Data channel ${label} is not open`);
    }
    return channel;
  }

  async sendDataChannel(label: string, data: string | ArrayBuffer | ArrayBufferView, timeoutMs = 10_000): Promise<void> {
    const channel = await this.waitForDataChannel(label, timeoutMs);
    if (typeof data === 'string' || data instanceof ArrayBuffer) {
      sendChannelData(channel, data);
      return;
    }
    const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    sendChannelData(channel, view);
  }

  async waitForPrimaryDisplay(timeoutMs = 10_000): Promise<DisplayInfo> {
    if (this.primaryDisplay) {
      return this.primaryDisplay;
    }
    return Promise.race([
      this.primaryDisplayReady.promise,
      new Promise<DisplayInfo>((_, reject) =>
        setTimeout(() => reject(new Error(`Timed out waiting for primary display on ${this.options.deviceId}`)), timeoutMs),
      ),
    ]);
  }

  async request(op: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    return this.sendAutomationRequest(op, args, timeoutMs);
  }

  async initializeAdb(timeoutMs = ADB_DEFAULT_TIMEOUT_MS): Promise<void> {
    await this.adbSession.initialize(timeoutMs);
  }

  async adbExec(command: string, timeoutMs = ADB_DEFAULT_TIMEOUT_MS): Promise<Uint8Array> {
    return this.adbSession.exec(command, timeoutMs);
  }

  async adbShell(command: string, timeoutMs = ADB_DEFAULT_TIMEOUT_MS): Promise<string> {
    return this.adbSession.shell(command, timeoutMs);
  }

  async adbShellOpen(timeoutMs = ADB_DEFAULT_TIMEOUT_MS): Promise<{ shellId: string }> {
    return this.adbSession.shellOpen(timeoutMs);
  }

  async adbShellWrite(shellId: string, input: string | Uint8Array | ArrayBuffer | ArrayBufferView, timeoutMs = ADB_DEFAULT_TIMEOUT_MS): Promise<{ byteLength: number }> {
    return this.adbSession.shellWrite(shellId, toUint8Array(input), timeoutMs);
  }

  async adbShellRead(shellId: string, timeoutMs = 1000): Promise<AdbShellReadResult> {
    return this.adbSession.shellRead(shellId, timeoutMs);
  }

  async adbShellClose(shellId: string): Promise<{ closed: boolean }> {
    return this.adbSession.shellClose(shellId);
  }

  async adbPushFile(
    data: Uint8Array | ArrayBuffer | ArrayBufferView,
    remotePath: string,
    options?: { mode?: string; timeoutMs?: number; onProgress?: (progress: AdbPushProgress) => void },
  ): Promise<{ remotePath: string; byteLength: number; mode?: string }> {
    if (options?.mode !== undefined && !/^[0-7]{3,4}$/.test(options.mode)) throw new Error('Invalid ADB file mode');
    const bytes = toUint8Array(data);
    await this.adbSession.pushFile(bytes, remotePath, {
      mode: options?.mode === undefined ? 0o644 : Number.parseInt(options.mode, 8),
      timeoutMs: options?.timeoutMs,
      onProgress: options?.onProgress,
    });
    return { remotePath, byteLength: bytes.byteLength, ...(options?.mode ? { mode: options.mode } : {}) };
  }

  async captureScreenshotPng(timeoutMs = ADB_DEFAULT_TIMEOUT_MS): Promise<Uint8Array> {
    return this.adbExec('/system/bin/screencap -p', timeoutMs);
  }

  async setCameraVideoSource(source: 'webrtc' | 'file', filename?: string): Promise<void> {
    await this.sendCameraControlCommand({
      op: CAMERA_CONTROL_CMD_SET_VIDEO_SOURCE,
      payloadParts: [
        new Uint8Array([source === 'file' ? CAMERA_CONTROL_VIDEO_SOURCE_FILE : CAMERA_CONTROL_VIDEO_SOURCE_WEBRTC]),
        ...(source === 'file' && filename ? [encodeCameraControlString(filename)] : []),
      ],
    });
  }

  async downloadCameraFileFromUrl(args: { url: string; filename: string }): Promise<void> {
    await this.sendCameraControlCommand({
      op: CAMERA_CONTROL_CMD_DOWNLOAD_FILE_URL,
      payloadParts: [encodeCameraControlString(args.filename), encodeCameraControlString(args.url)],
    });
  }

  async uploadCameraFile(
    data: Uint8Array | ArrayBuffer | ArrayBufferView,
    filename: string,
    options?: { chunkSize?: number; onProgress?: (progress: CameraControlUploadProgress) => void },
  ): Promise<void> {
    const channel = await this.waitForDataChannel(CAMERA_CONTROL_CHANNEL_LABEL);
    await uploadCameraFileOverChannel({
      channel,
      file: toUint8Array(data),
      filename,
      msgId: this.nextCameraMsgId++,
      ...options,
    });
  }

  async listCameraFiles(): Promise<{ files: Array<{ filename: string; size: number }> }> {
    return this.sendCameraControlCommand({
      op: CAMERA_CONTROL_CMD_LIST_FILES,
      parser: (view, offset) => {
        let nextOffset = offset;
        const count = view.getUint16(nextOffset, false);
        nextOffset += 2;
        const files: Array<{ filename: string; size: number }> = [];
        for (let index = 0; index < count; index += 1) {
          const filename = readCameraControlString(view, nextOffset);
          nextOffset = filename.nextOffset;
          const sizeHigh = view.getUint32(nextOffset, false);
          const sizeLow = view.getUint32(nextOffset + 4, false);
          nextOffset += 8;
          files.push({ filename: filename.value, size: sizeHigh * 0x100000000 + sizeLow });
        }
        return { files };
      },
    }) as Promise<{ files: Array<{ filename: string; size: number }> }>;
  }

  async deleteCameraFiles(filenames: string[]): Promise<void> {
    await this.sendCameraControlCommand({
      op: CAMERA_CONTROL_CMD_DELETE_FILES,
      payloadParts: [encodeCameraControlUint16(filenames.length), ...filenames.map((filename) => encodeCameraControlString(filename))],
    });
  }

  close(reason = new Error(`Automation session closed for ${this.options.deviceId}`)): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.terminated.reject(reason);
    for (const deferred of [this.configReceived, this.peerConnected, this.requiredChannelOpen, this.primaryDisplayReady, ...this.channelOpenDeferred.values()]) {
      if (!deferred.settled) deferred.reject(reason);
    }
    for (const pending of this.pendingAutomationRequests.values()) {
      clearTimeout(pending.timer);
      pending.deferred.reject(new Error(`Automation session closed for ${this.options.deviceId}`));
    }
    this.pendingAutomationRequests.clear();
    for (const pending of this.pendingCameraResponses.values()) {
      pending.reject(new Error(`Automation session closed for ${this.options.deviceId}`));
    }
    this.pendingCameraResponses.clear();
    this.adbSession.reset();
    for (const channel of [...this.outboundChannels.values(), ...this.inboundChannels.values()]) {
      try {
        channel.close();
      } catch {
        // ignore close errors
      }
    }
    this.outboundChannels.clear();
    this.inboundChannels.clear();
    this.transport.destroy('closed');
    try {
      this.ws?.close();
    } catch {
      // ignore close errors
    }
    this.ws = null;
    try {
      this.pc?.close();
    } catch {
      // ignore close errors
    }
    this.pc = null;
  }

  private createOutboundChannels(): void {
    if (!this.pc) {
      return;
    }
    for (const label of this.options.rawAdb ? [ADB_CHANNEL_LABEL] : OUTBOUND_CHANNELS) {
      // Cuttlefish host (the offerer) pre-creates automation-channel. As the
      // answerer we cannot DCEP-negotiate a duplicate without renegotiation;
      // a same-label createDataChannel here yields a half-open stream whose
      // bytes silently drop. Receive the host's channel via ondatachannel.
      if (label === AUTOMATION_CHANNEL_LABEL) continue;
      this.attachChannel(this.pc.createDataChannel(label), true);
    }
  }

  private attachChannel(channel: RTCDataChannel, outbound: boolean): void {
    if (!this.channelOpenDeferred.has(channel.label)) {
      this.channelOpenDeferred.set(channel.label, createDeferred<void>());
    }
    if (
      channel.label === AUTOMATION_CHANNEL_LABEL ||
      channel.label === 'bluetooth-channel' ||
      channel.label === ADB_CHANNEL_LABEL ||
      channel.label === CAMERA_CONTROL_CHANNEL_LABEL ||
      channel.label === 'camera-data-channel'
    ) {
      channel.binaryType = 'arraybuffer';
    }
    if (outbound) {
      this.outboundChannels.set(channel.label, channel);
    } else {
      this.inboundChannels.set(channel.label, channel);
    }
    channel.onopen = () => {
      this.openChannelLabels.add(channel.label);
      const deferred = this.channelOpenDeferred.get(channel.label);
      if (deferred && !deferred.settled) {
        deferred.resolve();
      }
      if (channel.label === (this.options.rawAdb ? ADB_CHANNEL_LABEL : INPUT_CHANNEL_LABEL) && !this.requiredChannelOpen.settled) {
        this.requiredChannelOpen.resolve();
      }
    };
    channel.onclose = () => this.openChannelLabels.delete(channel.label);
    channel.onerror = () => {
      if (!this.closed && channel.label === INPUT_CHANNEL_LABEL) {
        this.fail(new Error(`Required data channel errored for ${this.options.deviceId}`));
      }
    };
    channel.onmessage = (event) => {
      const listeners = this.channelMessageListeners.get(channel.label);
      if (listeners) {
        for (const listener of listeners) {
          listener(event.data);
        }
      }
      if (channel.label === AUTOMATION_CHANNEL_LABEL) {
        const buffer = normalizeData(event.data);
        if (buffer) {
          this.transport.feed(buffer);
        }
        return;
      }
      if (channel.label === ADB_CHANNEL_LABEL) {
        if (this.options.rawAdb) return;
        this.handleAdbChannelMessage(event.data);
        return;
      }
      if (channel.label === CAMERA_CONTROL_CHANNEL_LABEL) {
        this.handleCameraControlChannelMessage(event.data);
      }
    };
  }

  private async sendAutomationRequest(
    op: string,
    args?: Record<string, unknown>,
    timeoutMs = AUTOMATION_IDLE_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    await this.waitForAutomationChannel(timeoutMs);
    const id = this.nextRequestId++;
    const deferred = createDeferred<Record<string, unknown>>();
    const onIdleTimeout = () => {
      this.pendingAutomationRequests.delete(id);
      deferred.reject(new TelephortAutomationError(`client_idle_timeout after ${timeoutMs}ms of no progress`, 'client_idle_timeout'));
    };
    const timer = setTimeout(onIdleTimeout, timeoutMs);
    this.pendingAutomationRequests.set(id, {
      target: op,
      deferred,
      timer,
      idleMs: timeoutMs,
      onIdleTimeout,
    });

    const envelope = args ? { type: 'req', target: op, data: args } : { type: 'req', target: op };
    const payload = new TextEncoder().encode(JSON.stringify(envelope)).buffer;
    try {
      void this.transport.sendMessage(id, payload).catch((error) => {
        const pending = this.pendingAutomationRequests.get(id);
        if (!pending) {
          return;
        }
        this.pendingAutomationRequests.delete(id);
        clearTimeout(pending.timer);
        pending.deferred.reject(new TelephortAutomationError(`transport_error: ${(error as Error).message}`, 'transport_error', error));
      });
      return await deferred.promise;
    } finally {
      this.pendingAutomationRequests.delete(id);
    }
  }

  private handleAutomationPayload(msgId: number, payload: ArrayBuffer): void {
    let parsed: AutomationResponseEnvelope | AutomationEventEnvelope | null = null;
    try {
      parsed = JSON.parse(new TextDecoder().decode(new Uint8Array(payload))) as AutomationResponseEnvelope | AutomationEventEnvelope;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') {
      return;
    }
    if (parsed.type === 'evt') {
      const event = { id: msgId, event: parsed.target, data: parsed.data ?? {} };
      for (const listener of this.automationEventListeners) {
        listener(event);
      }
      return;
    }
    if (parsed.type !== 'res') {
      return;
    }
    const pending = this.pendingAutomationRequests.get(msgId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingAutomationRequests.delete(msgId);
    const data = parsed.data ?? {};
    if (data.ok) {
      pending.deferred.resolve(data.result ?? {});
      return;
    }
    pending.deferred.reject(new TelephortAutomationError(data.message || 'automation request failed', data.code ?? 'automation_error', parsed));
  }

  private handleAutomationPeerError(code: string, message: string, msgId: number | null): void {
    if (msgId == null) {
      return;
    }
    const pending = this.pendingAutomationRequests.get(msgId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingAutomationRequests.delete(msgId);
    pending.deferred.reject(new TelephortAutomationError(`transport_error: ${message || code}`, 'transport_error'));
  }

  private handleAutomationProgress(msgId: number): void {
    const pending = this.pendingAutomationRequests.get(msgId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    pending.timer = setTimeout(pending.onIdleTimeout, pending.idleMs);
  }

  private sendAutomationFrame(frame: ArrayBuffer): void {
    const channel = this.outboundChannels.get(AUTOMATION_CHANNEL_LABEL) ?? this.inboundChannels.get(AUTOMATION_CHANNEL_LABEL);
    if (!channel || channel.readyState !== 'open') {
      throw new Error(`${AUTOMATION_CHANNEL_LABEL} is not open`);
    }
    channel.send(frame);
  }

  private sendAdbFrame(frame: ArrayBuffer): void {
    const channel = this.outboundChannels.get(ADB_CHANNEL_LABEL) ?? this.inboundChannels.get(ADB_CHANNEL_LABEL);
    if (!channel || channel.readyState !== 'open') {
      throw new Error(`${ADB_CHANNEL_LABEL} is not open`);
    }
    channel.send(frame);
  }

  private sendCameraControlFrame(frame: ArrayBuffer): void {
    const channel = this.outboundChannels.get(CAMERA_CONTROL_CHANNEL_LABEL) ?? this.inboundChannels.get(CAMERA_CONTROL_CHANNEL_LABEL);
    if (!channel || channel.readyState !== 'open') {
      throw new Error(`${CAMERA_CONTROL_CHANNEL_LABEL} is not open`);
    }
    channel.send(frame);
  }

  private async sendCameraControlCommand(args: {
    op: number;
    payloadParts?: Uint8Array[];
    parser?: (view: DataView, offset: number) => unknown;
  }): Promise<unknown> {
    await this.waitForDataChannel(CAMERA_CONTROL_CHANNEL_LABEL);
    const msgId = this.nextCameraMsgId++;
    const header = encodeCameraControlHeader(CAMERA_CONTROL_KIND_COMMAND, args.op, msgId);
    const pending = new Promise<unknown>((resolve, reject) => {
      this.pendingCameraResponses.set(msgId, { resolve, reject, parser: args.parser });
    });
    try {
      this.sendCameraControlFrame(concatCameraControlParts([header, ...(args.payloadParts ?? [])]));
    } catch (error) {
      this.pendingCameraResponses.delete(msgId);
      throw error;
    }
    return pending;
  }

  private handleCameraControlChannelMessage(data: unknown): void {
    const buffer = normalizeData(data);
    if (!buffer || buffer.byteLength < 6) {
      return;
    }
    const view = new DataView(buffer);
    const kind = view.getUint8(0);
    const op = view.getUint8(1);
    const msgId = view.getUint32(2, false);
    let offset = 6;

    if (kind !== CAMERA_CONTROL_KIND_RESPONSE) {
      return;
    }

    if (op === CAMERA_CONTROL_RESP_OK || op === CAMERA_CONTROL_RESP_ERROR) {
      const pending = this.pendingCameraResponses.get(msgId);
      if (!pending) {
        return;
      }
      this.pendingCameraResponses.delete(msgId);
      if (op === CAMERA_CONTROL_RESP_OK) {
        pending.resolve(pending.parser ? pending.parser(view, offset) : {});
        return;
      }
      pending.reject(new Error(readCameraControlString(view, offset).value || 'camera control error'));
      return;
    }

    if (op === CAMERA_CONTROL_RESP_CHUNK_OK || op === CAMERA_CONTROL_RESP_CHUNK_ERROR) {
      const chunkId = view.getUint32(offset, false);
      offset += 4;
      const key = `${msgId}:${chunkId}`;
      const pending = this.pendingCameraResponses.get(key);
      if (!pending) {
        return;
      }
      this.pendingCameraResponses.delete(key);
      if (op === CAMERA_CONTROL_RESP_CHUNK_OK) {
        pending.resolve({});
        return;
      }
      pending.reject(new Error(readCameraControlString(view, offset).value || 'camera chunk error'));
    }
  }

  private handleAdbChannelMessage(data: unknown): void {
    const buffer = normalizeData(data);
    if (buffer) this.adbSession.feed(buffer);
  }

  private async connectWebSocket(): Promise<void> {
    const WebSocketCtor = this.resolveWebSocket();
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocketCtor(this.options.signalingUrl);
      this.ws = ws;
      const onOpen = () => {
        if (this.closed) return;
        try {
          this.sendSignaling({
            message_type: CONNECT_MESSAGE_TYPE,
            device_id: this.options.deviceId,
            token: this.options.webrtcToken,
            team_id: this.options.teamId,
          });
          resolve();
        } catch (error) {
          this.fail(error instanceof Error ? error : new Error(String(error)));
          reject(error);
        }
      };
      const onMessage = async (event: { data: unknown }) => {
        if (this.closed) return;
        try {
          await this.handleSignalingMessage(toText(event.data));
        } catch (error) {
          this.fail(error instanceof Error ? error : new Error(String(error)));
          reject(error);
        }
      };
      const onError = (event: unknown) => {
        const error = event instanceof Error ? event : new Error('Signaling websocket error');
        this.fail(error);
        reject(error);
      };
      const onClose = () => {
        if (!this.closed) {
          const error = new Error(`Signaling websocket closed for ${this.options.deviceId}`);
          this.fail(error);
          reject(error);
        }
      };
      attachWs(ws, 'open', onOpen);
      attachWs(ws, 'message', onMessage as (event: unknown) => void);
      attachWs(ws, 'error', onError);
      attachWs(ws, 'close', onClose);
    });
  }

  private async handleSignalingMessage(raw: string): Promise<void> {
    const message = JSON.parse(raw) as SignalingEnvelope;
    if (message.error) {
      throw new Error(message.error);
    }
    if (message.message_type === 'ping') {
      this.sendSignaling({ message_type: 'pong' });
      return;
    }
    if (message.message_type === CONFIG_MESSAGE_TYPE) {
      if (message.ice_servers && this.pc) {
        this.pc.setConfiguration({ iceServers: message.ice_servers });
      }
      if (!this.configReceived.settled) {
        this.configReceived.resolve();
      }
      this.sendSignaling({
        message_type: FORWARD_MESSAGE_TYPE,
        payload: { type: 'request-offer', ice_servers: message.ice_servers ?? [] },
      });
      return;
    }
    if (message.message_type === DEVICE_INFO_MESSAGE_TYPE) {
      this.lastDeviceInfo = message.device_info;
      return;
    }
    if (message.message_type !== DEVICE_MESSAGE_TYPE || !message.payload) {
      return;
    }
    const type = typeof message.payload.type === 'string' ? message.payload.type : '';
    if (type === 'offer') {
      await this.handleOffer(message.payload);
    } else if (type === 'answer') {
      await this.handleAnswer(message.payload);
    } else if (type === 'ice-candidate') {
      await this.handleRemoteIceCandidate(message.payload);
    } else if (type === 'description' && message.payload.description && typeof message.payload.description === 'object') {
      this.lastDeviceInfo = message.payload.description as Record<string, unknown>;
    }
  }

  private async handleOffer(payload: Record<string, unknown>): Promise<void> {
    if (!this.pc || typeof payload.sdp !== 'string') {
      return;
    }
    await this.pc.setRemoteDescription({ type: 'offer', sdp: payload.sdp });
    if (this.options.rawAdb) {
      for (const transceiver of this.pc.getTransceivers()) transceiver.direction = 'inactive';
    }
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    this.sendSignaling({ message_type: FORWARD_MESSAGE_TYPE, payload: { type: 'answer', sdp: answer.sdp } });
    this.allowIceCandidates = true;
    await this.flushPendingIceCandidates();
  }

  private async handleAnswer(payload: Record<string, unknown>): Promise<void> {
    if (!this.pc || typeof payload.sdp !== 'string') {
      return;
    }
    await this.pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp });
    this.allowIceCandidates = true;
    await this.flushPendingIceCandidates();
  }

  private async handleRemoteIceCandidate(payload: Record<string, unknown>): Promise<void> {
    const candidateValue =
      typeof payload.candidate === 'string'
        ? payload.candidate
        : payload.candidate && typeof payload.candidate === 'object' && typeof (payload.candidate as { candidate?: unknown }).candidate === 'string'
          ? String((payload.candidate as { candidate: string }).candidate)
          : '';
    if (!candidateValue) {
      return;
    }
    const candidate: PendingIceCandidate = {
      candidate: candidateValue,
      sdpMid: readIceCandidateMid(payload),
      sdpMLineIndex: readIceCandidateMLineIndex(payload),
    };
    if (!this.allowIceCandidates || !this.pc) {
      this.pendingIceCandidates.push(candidate);
      return;
    }
    const RTCIceCandidateCtor = this.resolveRTCIceCandidate();
    await this.pc.addIceCandidate(new RTCIceCandidateCtor(candidate));
  }

  private async flushPendingIceCandidates(): Promise<void> {
    if (!this.pc || !this.allowIceCandidates) {
      return;
    }
    const RTCIceCandidateCtor = this.resolveRTCIceCandidate();
    while (this.pendingIceCandidates.length > 0) {
      const candidate = this.pendingIceCandidates.shift();
      if (candidate) {
        await this.pc.addIceCandidate(new RTCIceCandidateCtor(candidate));
      }
    }
  }

  private sendSignaling(payload: Record<string, unknown>): void {
    if (!this.ws) {
      throw new Error('Signaling websocket is not connected');
    }
    this.ws.send(JSON.stringify(payload));
  }

  private waitForChannel(label: string, timeoutMs: number): Promise<void> {
    let deferred = this.channelOpenDeferred.get(label);
    if (!deferred) {
      deferred = createDeferred<void>();
      this.channelOpenDeferred.set(label, deferred);
    }
    return Promise.race([
      deferred.promise,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs)),
    ]);
  }

  private handleTrack(event: RTCTrackEvent): void {
    if (event.track.kind !== 'video') {
      return;
    }
    const settings = typeof event.track.getSettings === 'function' ? event.track.getSettings() : {};
    const width = Number(settings.width ?? 0);
    const height = Number(settings.height ?? 0);
    if (width > 0 && height > 0 && !this.primaryDisplay) {
      const streamId = event.streams[0]?.id || event.track.id || 'display_0';
      this.primaryDisplay = { width, height, label: streamId.startsWith('display_') ? streamId : 'display_0' };
      if (!this.primaryDisplayReady.settled) {
        this.primaryDisplayReady.resolve(this.primaryDisplay);
      }
    }
  }

  private fail(error: Error): void {
    if (this.closed) {
      return;
    }
    this.close(error);
  }

  private resolveWebSocket(): new (url: string) => WebSocketLike {
    const ctor = this.options.runtime?.WebSocket ?? globalThis.WebSocket;
    if (!ctor) {
      throw new Error('WebSocket is not available. Pass runtime.WebSocket for Node usage.');
    }
    return ctor as new (url: string) => WebSocketLike;
  }

  private resolveRTCPeerConnection(): typeof RTCPeerConnection {
    const ctor = this.options.runtime?.RTCPeerConnection ?? globalThis.RTCPeerConnection;
    if (!ctor) {
      throw new Error('RTCPeerConnection is not available. Pass runtime.RTCPeerConnection for Node usage.');
    }
    return ctor;
  }

  private resolveRTCIceCandidate(): typeof RTCIceCandidate {
    const ctor = this.options.runtime?.RTCIceCandidate ?? globalThis.RTCIceCandidate;
    if (!ctor) {
      throw new Error('RTCIceCandidate is not available. Pass runtime.RTCIceCandidate for Node usage.');
    }
    return ctor;
  }
}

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

function normalizeData(data: unknown): ArrayBuffer | null {
  if (data instanceof ArrayBuffer) {
    return data;
  }
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice().buffer;
  }
  return null;
}

function toUint8Array(data: string | Uint8Array | ArrayBuffer | ArrayBufferView): Uint8Array {
  if (typeof data === 'string') {
    return new TextEncoder().encode(data);
  }
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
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

function encodeCameraControlHeader(kind: number, op: number, msgId: number): Uint8Array {
  const header = new Uint8Array(6);
  header[0] = kind;
  header[1] = op;
  new DataView(header.buffer).setUint32(2, msgId, false);
  return header;
}

function encodeCameraControlUint16(value: number): Uint8Array {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, false);
  return bytes;
}

function encodeCameraControlUint32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

function encodeCameraControlString(value: string): Uint8Array {
  const encoded = new TextEncoder().encode(value);
  const out = new Uint8Array(2 + encoded.length);
  out.set(encodeCameraControlUint16(encoded.length), 0);
  out.set(encoded, 2);
  return out;
}

function concatCameraControlParts(parts: Uint8Array[]): ArrayBuffer {
  return concatUint8Arrays(parts).slice().buffer as ArrayBuffer;
}

function readCameraControlString(view: DataView, offset: number): { value: string; nextOffset: number } {
  const length = view.getUint16(offset, false);
  const start = offset + 2;
  const bytes = new Uint8Array(view.buffer, view.byteOffset + start, length);
  return {
    value: new TextDecoder().decode(bytes),
    nextOffset: start + length,
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(message)), timeoutMs)),
  ]);
}

function toText(data: unknown): string {
  if (typeof data === 'string') {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    return new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  }
  return String(data);
}

function readIceCandidateMid(payload: Record<string, unknown>): string | undefined {
  const nested = payload.candidate && typeof payload.candidate === 'object'
    ? payload.candidate as Record<string, unknown> : undefined;
  for (const source of [payload, nested]) {
    if (!source) continue;
    for (const field of ['sdpMid', 'mid']) {
      if (typeof source[field] === 'string') return source[field];
    }
  }
  return undefined;
}

function readIceCandidateMLineIndex(payload: Record<string, unknown>): number | undefined {
  const nested = payload.candidate && typeof payload.candidate === 'object'
    ? payload.candidate as Record<string, unknown> : undefined;
  for (const source of [payload, nested]) {
    if (!source) continue;
    for (const field of ['sdpMLineIndex', 'mLineIndex']) {
      const value = source[field];
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
    }
  }
  return undefined;
}

function attachWs(ws: WebSocketLike, type: string, listener: (event: unknown) => void): void {
  if (ws.addEventListener) {
    ws.addEventListener(type, listener);
    return;
  }
  const eventName = `on${type}` as keyof WebSocketLike;
  (ws as unknown as Record<string, unknown>)[eventName] = listener;
}

function sendChannelData(channel: RTCDataChannel, data: string | ArrayBuffer | ArrayBufferView): void {
  (channel.send as (value: string | ArrayBuffer | ArrayBufferView) => void)(data);
}
