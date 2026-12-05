from __future__ import annotations

import asyncio
import base64
import ipaddress
import json
import math
import os
import time
from collections.abc import Awaitable, Callable
from typing import Any

from .automation_transport import AutomationTransportEndpoint
from .errors import TelephortAutomationError

CONNECT_MESSAGE_TYPE = "connect"
FORWARD_MESSAGE_TYPE = "forward"
CONFIG_MESSAGE_TYPE = "config"
DEVICE_INFO_MESSAGE_TYPE = "device_info"
DEVICE_MESSAGE_TYPE = "device_msg"
INPUT_CHANNEL_LABEL = "input-channel"
AUTOMATION_CHANNEL_LABEL = "automation-channel"
ADB_CHANNEL_LABEL = "adb-channel"
CAMERA_CONTROL_CHANNEL_LABEL = "camera-control-channel"
DEFAULT_CONNECTION_TIMEOUT = 20.0
AUTOMATION_IDLE_TIMEOUT = 30.0
ADB_HEADER_SIZE = 24
ADB_COMMAND_CNXN = 0x4E584E43
ADB_COMMAND_OPEN = 0x4E45504F
ADB_COMMAND_OKAY = 0x59414B4F
ADB_COMMAND_CLSE = 0x45534C43
ADB_COMMAND_WRTE = 0x45545257
ADB_DEFAULT_TIMEOUT = 15.0
CAMERA_CONTROL_KIND_COMMAND = 0x01
CAMERA_CONTROL_KIND_RESPONSE = 0x02
CAMERA_CONTROL_CMD_SET_VIDEO_SOURCE = 0x01
CAMERA_CONTROL_CMD_DOWNLOAD_FILE_URL = 0x02
CAMERA_CONTROL_CMD_DOWNLOAD_FILE_CHUNK = 0x03
CAMERA_CONTROL_CMD_LIST_FILES = 0x04
CAMERA_CONTROL_CMD_DELETE_FILES = 0x05
CAMERA_CONTROL_RESP_OK = 0x80
CAMERA_CONTROL_RESP_ERROR = 0x81
CAMERA_CONTROL_RESP_CHUNK_OK = 0x82
CAMERA_CONTROL_RESP_CHUNK_ERROR = 0x83
CAMERA_CONTROL_VIDEO_SOURCE_WEBRTC = 0
CAMERA_CONTROL_VIDEO_SOURCE_FILE = 1
OUTBOUND_CHANNELS = [
    INPUT_CHANNEL_LABEL,
    AUTOMATION_CHANNEL_LABEL,
    "sensors-channel",
    "location-channel",
    "kml-locations-channel",
    "gpx-locations-channel",
    "bluetooth-channel",
    ADB_CHANNEL_LABEL,
    "camera-data-channel",
    "lights-channel",
]


class DeviceAutomationSession:
    def __init__(
        self,
        device_id: str,
        webrtc_token: str,
        signaling_url: str,
        team_id: str | None = None,
        timeout: float = DEFAULT_CONNECTION_TIMEOUT,
    ) -> None:
        self.device_id = device_id
        self.webrtc_token = webrtc_token
        self.signaling_url = signaling_url
        self.team_id = team_id
        self.timeout = timeout
        self.pc = None
        self.ws = None
        self.device_info: dict[str, Any] | None = None
        self._closed = False
        self._allow_ice = False
        self._pending_ice: list[dict[str, Any]] = []
        self._ice_servers: list[dict[str, Any]] = []
        self._channels: dict[str, Any] = {}
        self._channel_events: dict[str, asyncio.Event] = {label: asyncio.Event() for label in OUTBOUND_CHANNELS}
        self._pending_requests: dict[int, tuple[str, asyncio.Future, asyncio.TimerHandle, float]] = {}
        self._request_id = 1
        self._automation_listeners: set[Callable[[dict[str, Any]], None]] = set()
        self._channel_message_listeners: dict[str, set[Callable[[Any], None]]] = {}
        self._adb_connected = asyncio.Event()
        self._adb_receive_buffer = bytearray()
        self._adb_next_local_id = 1
        self._adb_streams: dict[int, dict[str, Any]] = {}
        self._adb_shell_streams: dict[str, dict[str, Any]] = {}
        self._next_camera_msg_id = 1
        self._pending_camera_responses: dict[int | str, asyncio.Future] = {}
        self._pending_camera_parsers: dict[int, Callable[[bytes], Any]] = {}
        self._peer_connected = asyncio.Event()
        self._config_received = asyncio.Event()
        self._required_channel_open = asyncio.Event()
        self._transport = AutomationTransportEndpoint(
            self._send_automation_frame,
            self._handle_automation_payload,
            self._handle_automation_peer_error,
            self._handle_automation_progress,
        )

    async def connect(self) -> None:
        try:
            from aiortc import RTCConfiguration, RTCIceServer, RTCPeerConnection
        except ImportError as error:
            raise RuntimeError("Install telephort-sdk[webrtc] to use WebRTC automation") from error

        await asyncio.wait_for(self._connect_websocket(), timeout=self.timeout)
        await asyncio.wait_for(self._config_received.wait(), timeout=self.timeout)

        ice_servers = [
            RTCIceServer(
                urls=server.get("urls") or [],
                username=server.get("username"),
                credential=server.get("credential"),
            )
            for server in self._ice_servers
            if isinstance(server, dict) and server.get("urls")
        ] or [RTCIceServer(urls=["stun:stun.l.google.com:19302"])]
        _debug_webrtc(
            "ice_servers="
            + json.dumps(
                [
                    {
                        "urls": server.get("urls"),
                        "hasUsername": bool(server.get("username")),
                        "hasCredential": bool(server.get("credential")),
                    }
                    for server in self._ice_servers
                    if isinstance(server, dict)
                ]
            )
        )
        self.pc = RTCPeerConnection(RTCConfiguration(iceServers=ice_servers))

        @self.pc.on("icecandidate")
        async def on_icecandidate(candidate):
            if not candidate or not self.ws or not self._allow_ice:
                return
            await self._send_signaling(
                {
                    "message_type": FORWARD_MESSAGE_TYPE,
                    "payload": {
                        "type": "ice-candidate",
                        "candidate": {
                            "candidate": candidate.to_sdp(),
                            "sdpMid": getattr(candidate, "sdpMid", None) or "0",
                            "sdpMLineIndex": getattr(candidate, "sdpMLineIndex", None),
                        },
                    },
                }
            )

        @self.pc.on("connectionstatechange")
        async def on_connectionstatechange():
            _debug_webrtc(f"connection_state={self.pc.connectionState}")
            if self.pc.connectionState == "connected":
                self._peer_connected.set()
            elif self.pc.connectionState in {"failed", "disconnected", "closed"} and not self._closed:
                await self.close()

        @self.pc.on("iceconnectionstatechange")
        async def on_iceconnectionstatechange():
            _debug_webrtc(f"ice_connection_state={self.pc.iceConnectionState}")

        @self.pc.on("icegatheringstatechange")
        async def on_icegatheringstatechange():
            _debug_webrtc(f"ice_gathering_state={self.pc.iceGatheringState}")

        @self.pc.on("datachannel")
        def on_datachannel(channel):
            self._attach_channel(channel)

        for label in OUTBOUND_CHANNELS:
            if label == AUTOMATION_CHANNEL_LABEL:
                continue
            self._attach_channel(self.pc.createDataChannel(label))

        await self._send_request_offer()
        await asyncio.wait_for(self._peer_connected.wait(), timeout=self.timeout)
        await asyncio.wait_for(self._required_channel_open.wait(), timeout=self.timeout)

    def on_automation_event(self, listener: Callable[[dict[str, Any]], None]) -> Callable[[], None]:
        self._automation_listeners.add(listener)

        def unsubscribe() -> None:
            self._automation_listeners.discard(listener)

        return unsubscribe

    def on_data_channel_message(self, label: str, listener: Callable[[Any], None]) -> Callable[[], None]:
        listeners = self._channel_message_listeners.setdefault(label, set())
        listeners.add(listener)

        def unsubscribe() -> None:
            listeners.discard(listener)

        return unsubscribe

    def get_open_channel_labels(self) -> list[str]:
        return sorted(label for label, channel in self._channels.items() if getattr(channel, "readyState", None) == "open")

    async def wait_for_data_channel(self, label: str, timeout: float = 10.0):
        channel = self._channels.get(label)
        if channel and getattr(channel, "readyState", None) == "open":
            return channel
        event = self._channel_events.setdefault(label, asyncio.Event())
        await asyncio.wait_for(event.wait(), timeout=timeout)
        return self._channels[label]

    async def wait_for_automation_channel(self, timeout: float = 10.0):
        return await self.wait_for_data_channel(AUTOMATION_CHANNEL_LABEL, timeout)

    async def send_data_channel(self, label: str, data: str | bytes, timeout: float = 10.0) -> None:
        channel = await self.wait_for_data_channel(label, timeout)
        channel.send(data)

    async def request(self, op: str, args: dict[str, Any] | None = None, timeout: float = AUTOMATION_IDLE_TIMEOUT) -> dict[str, Any]:
        await self.wait_for_data_channel(AUTOMATION_CHANNEL_LABEL, timeout)
        msg_id = self._request_id
        self._request_id += 1
        _debug_webrtc(f"automation_request_start id={msg_id} op={op}")
        loop = asyncio.get_running_loop()
        future = loop.create_future()

        def on_timeout() -> None:
            self._pending_requests.pop(msg_id, None)
            if not future.done():
                future.set_exception(TelephortAutomationError(f"client_idle_timeout after {timeout}s", "client_idle_timeout"))

        timer = loop.call_later(timeout, on_timeout)
        self._pending_requests[msg_id] = (op, future, timer, timeout)
        envelope = {"type": "req", "target": op}
        if args is not None:
            envelope["data"] = args
        payload_text = json.dumps(envelope, separators=(",", ":"))
        _debug_webrtc(f"automation_payload_tx id={msg_id} text={payload_text}")
        try:
            await self._transport.send_message(msg_id, payload_text.encode("utf-8"))
            _debug_webrtc(f"automation_request_sent id={msg_id} op={op}")
            return await future
        finally:
            self._pending_requests.pop(msg_id, None)

    async def clipboard_set_text(self, text: str, **options) -> dict[str, Any]:
        return await self.request(
            "clipboard.set",
            {
                "label": options.get("label"),
                "pkg": options.get("pkg"),
                "sensitive": options.get("sensitive"),
                "items": [{"text": text}],
            },
            options.get("timeout", AUTOMATION_IDLE_TIMEOUT),
        )

    async def clipboard_get(self, **options) -> dict[str, Any]:
        return await self.request("clipboard.get", {"preferredMimeTypes": options.get("preferred_mime_types")}, options.get("timeout", AUTOMATION_IDLE_TIMEOUT))

    async def accessibility_tree(self, args: dict[str, Any] | None = None, timeout: float = AUTOMATION_IDLE_TIMEOUT) -> dict[str, Any]:
        return await self.request("a11y.tree", args, timeout)

    async def accessibility_find(self, args: dict[str, Any], timeout: float = AUTOMATION_IDLE_TIMEOUT) -> dict[str, Any]:
        return await self.request("a11y.find", args, timeout)

    async def accessibility_subscribe(self, args: dict[str, Any] | None = None, timeout: float = AUTOMATION_IDLE_TIMEOUT) -> dict[str, Any]:
        return await self.request("a11y.subscribe", args, timeout)

    async def action_tap(self, x: int, y: int, **kwargs) -> dict[str, Any]:
        return await self.request("input.tap", {"x": x, "y": y, **kwargs})

    async def action_input_text(self, text: str, delay_ms: int | None = None, timeout: float = AUTOMATION_IDLE_TIMEOUT) -> dict[str, Any]:
        return await self.request("input.text", {"text": text, "delayMs": delay_ms}, timeout)

    async def action_scroll(self, **kwargs) -> dict[str, Any]:
        return await self.request("input.scroll", kwargs)

    async def action_key(self, **kwargs) -> dict[str, Any]:
        return await self.request("input.key", kwargs)

    async def initialize_adb(self, timeout: float = ADB_DEFAULT_TIMEOUT) -> None:
        await self.wait_for_data_channel(ADB_CHANNEL_LABEL, timeout)
        if self._adb_connected.is_set():
            return
        self._send_adb_packet(ADB_COMMAND_CNXN, 0x01000000, 256 * 1024, b"workflow-runner:1:automation")
        await asyncio.wait_for(self._adb_connected.wait(), timeout=timeout)

    async def adb_exec(self, command: str, timeout: float = ADB_DEFAULT_TIMEOUT) -> bytes:
        await self.initialize_adb(timeout)
        local_id = self._adb_next_local_id
        self._adb_next_local_id += 1
        stream = self._create_adb_stream(local_id)
        self._adb_streams[local_id] = stream
        self._send_adb_packet(ADB_COMMAND_OPEN, local_id, 0, f"exec:{command}".encode())
        try:
            await asyncio.wait_for(stream["open"].wait(), timeout=timeout)
            await asyncio.wait_for(stream["close"].wait(), timeout=timeout)
            return b"".join(stream["output"])
        finally:
            self._adb_streams.pop(local_id, None)

    async def adb_shell(self, command: str, timeout: float = ADB_DEFAULT_TIMEOUT) -> str:
        return (await self.adb_exec(command, timeout)).decode("utf-8", errors="replace").strip()

    async def adb_shell_open(self, timeout: float = ADB_DEFAULT_TIMEOUT) -> dict[str, str]:
        await self.initialize_adb(timeout)
        local_id = self._adb_next_local_id
        self._adb_next_local_id += 1
        shell_id = f"adb-shell-{local_id}-{int(time.time() * 1000)}"
        stream = self._create_adb_stream(local_id, shell_id)
        self._adb_streams[local_id] = stream
        self._adb_shell_streams[shell_id] = stream
        self._send_adb_packet(ADB_COMMAND_OPEN, local_id, 0, b"shell:")
        try:
            await asyncio.wait_for(stream["open"].wait(), timeout=timeout)
            return {"shell_id": shell_id}
        except Exception:
            self._adb_streams.pop(local_id, None)
            self._adb_shell_streams.pop(shell_id, None)
            raise

    async def adb_shell_write(self, shell_id: str, data: str | bytes, timeout: float = ADB_DEFAULT_TIMEOUT) -> dict[str, int]:
        stream = self._require_adb_shell_stream(shell_id)
        if stream["closed"]:
            raise RuntimeError(f"ADB shell {shell_id} is closed")
        await asyncio.wait_for(stream["open"].wait(), timeout=timeout)
        remote_id = stream.get("remote_id")
        if remote_id is None:
            raise RuntimeError(f"ADB shell {shell_id} has no remote stream id")
        payload = data.encode() if isinstance(data, str) else data
        self._send_adb_packet(ADB_COMMAND_WRTE, stream["local_id"], remote_id, payload)
        return {"byte_length": len(payload)}

    async def adb_shell_read(self, shell_id: str, timeout: float = 1.0) -> dict[str, Any]:
        stream = self._require_adb_shell_stream(shell_id)
        if not stream["output"] and not stream["closed"] and timeout > 0:
            waiter = asyncio.get_running_loop().create_future()
            stream["waiters"].append(waiter)
            try:
                await asyncio.wait_for(waiter, timeout=timeout)
            except asyncio.TimeoutError:
                pass
        output = b"".join(stream["output"])
        stream["output"].clear()
        return {"output": output, "text": output.decode("utf-8", errors="replace"), "closed": stream["closed"]}

    async def adb_shell_close(self, shell_id: str) -> dict[str, bool]:
        stream = self._adb_shell_streams.get(shell_id)
        if not stream:
            return {"closed": True}
        remote_id = stream.get("remote_id")
        if not stream["closed"] and remote_id is not None:
            self._send_adb_packet(ADB_COMMAND_CLSE, stream["local_id"], remote_id)
        self._finish_adb_stream(stream)
        return {"closed": True}

    async def adb_push_file(self, data: bytes | bytearray | memoryview, remote_path: str, mode: str | None = None, timeout: float = ADB_DEFAULT_TIMEOUT) -> dict[str, Any]:
        payload = bytes(data)
        tmp_path = f"/data/local/tmp/telephort-sdk-push-{int(time.time() * 1000)}-{id(payload) & 0xffff}.b64"
        encoded = base64.b64encode(payload).decode("ascii")
        chunk_size = 32 * 1024
        await self.adb_shell(f"rm -f {_shell_escape(tmp_path)} && : > {_shell_escape(tmp_path)}", timeout)
        try:
            for offset in range(0, len(encoded), chunk_size):
                await self.adb_shell(f"printf %s {_shell_escape(encoded[offset:offset + chunk_size])} >> {_shell_escape(tmp_path)}", timeout)
            chmod = f" && chmod {_shell_escape(mode)} {_shell_escape(remote_path)}" if mode else ""
            await self.adb_shell(f"base64 -d {_shell_escape(tmp_path)} > {_shell_escape(remote_path)}{chmod}", timeout)
            remote_size = int((await self.adb_shell(f"wc -c < {_shell_escape(remote_path)}", timeout)).strip())
            if remote_size != len(payload):
                raise RuntimeError(f"ADB push size mismatch for {remote_path}: expected {len(payload)}, got {remote_size}")
            return {"remote_path": remote_path, "byte_length": len(payload), **({"mode": mode} if mode else {})}
        finally:
            try:
                await self.adb_shell(f"rm -f {_shell_escape(tmp_path)}", timeout)
            except Exception:
                pass

    async def capture_screenshot_png(self, timeout: float = ADB_DEFAULT_TIMEOUT) -> bytes:
        return await self.adb_exec("/system/bin/screencap -p", timeout)

    async def set_camera_video_source(self, source: str, filename: str | None = None) -> None:
        value = CAMERA_CONTROL_VIDEO_SOURCE_FILE if source == "file" else CAMERA_CONTROL_VIDEO_SOURCE_WEBRTC
        payload = bytes([value]) + (_encode_camera_string(filename) if value == CAMERA_CONTROL_VIDEO_SOURCE_FILE and filename else b"")
        await self._send_camera_control_command(CAMERA_CONTROL_CMD_SET_VIDEO_SOURCE, payload)

    async def download_camera_file_from_url(self, url: str, filename: str) -> None:
        await self._send_camera_control_command(CAMERA_CONTROL_CMD_DOWNLOAD_FILE_URL, _encode_camera_string(filename) + _encode_camera_string(url))

    async def upload_camera_file(self, data: bytes | bytearray | memoryview, filename: str, chunk_size: int = 248 * 1024, on_progress: Callable[[dict[str, int]], None] | None = None) -> None:
        await self.wait_for_data_channel(CAMERA_CONTROL_CHANNEL_LABEL)
        payload = bytes(data)
        chunk_count = max(1, math.ceil(len(payload) / chunk_size))
        msg_id = self._next_camera_msg_id
        self._next_camera_msg_id += 1
        futures = []
        for chunk_id in range(chunk_count):
            start = chunk_id * chunk_size
            chunk = payload[start:start + chunk_size]
            frame_payload = (
                _u32be(chunk_count)
                + _u32be(chunk_id)
                + bytes([1 if chunk_id == 0 else 0])
                + (_encode_camera_string(filename) if chunk_id == 0 else b"")
                + chunk
            )
            key = f"{msg_id}:{chunk_id}"
            future = asyncio.get_running_loop().create_future()
            self._pending_camera_responses[key] = future
            futures.append((chunk_id, future))
            self._send_camera_frame(CAMERA_CONTROL_KIND_COMMAND, CAMERA_CONTROL_CMD_DOWNLOAD_FILE_CHUNK, msg_id, frame_payload)
        for chunk_id, future in futures:
            await future
            if on_progress:
                on_progress({"sent": min(len(payload), (chunk_id + 1) * chunk_size), "total": len(payload)})

    async def list_camera_files(self) -> dict[str, Any]:
        def parse(payload: bytes) -> dict[str, Any]:
            offset = 0
            count = int.from_bytes(payload[offset:offset + 2], "big")
            offset += 2
            files = []
            for _ in range(count):
                filename, offset = _read_camera_string(payload, offset)
                size = int.from_bytes(payload[offset:offset + 8], "big")
                offset += 8
                files.append({"filename": filename, "size": size})
            return {"files": files}
        return await self._send_camera_control_command(CAMERA_CONTROL_CMD_LIST_FILES, parser=parse)

    async def delete_camera_files(self, filenames: list[str]) -> None:
        payload = len(filenames).to_bytes(2, "big") + b"".join(_encode_camera_string(name) for name in filenames)
        await self._send_camera_control_command(CAMERA_CONTROL_CMD_DELETE_FILES, payload)

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        for _, future, timer, _ in list(self._pending_requests.values()):
            timer.cancel()
            if not future.done():
                future.set_exception(TelephortAutomationError("automation session closed", "session_closed"))
        self._pending_requests.clear()
        for future in self._pending_camera_responses.values():
            if not future.done():
                future.set_exception(TelephortAutomationError("automation session closed", "session_closed"))
        self._pending_camera_responses.clear()
        self._pending_camera_parsers.clear()
        for stream in list(self._adb_streams.values()):
            self._finish_adb_stream(stream)
        await self._transport.close()
        if self.ws:
            await self.ws.close()
        if self.pc:
            await self.pc.close()

    def _attach_channel(self, channel) -> None:
        self._channels[channel.label] = channel
        event = self._channel_events.setdefault(channel.label, asyncio.Event())
        if getattr(channel, "readyState", None) == "open":
            event.set()
            if channel.label == INPUT_CHANNEL_LABEL:
                self._required_channel_open.set()

        @channel.on("open")
        def on_open():
            event.set()
            if channel.label == INPUT_CHANNEL_LABEL:
                self._required_channel_open.set()

        @channel.on("message")
        async def on_message(message):
            for listener in self._channel_message_listeners.get(channel.label, set()):
                listener(message)
            if channel.label == AUTOMATION_CHANNEL_LABEL:
                data = message if isinstance(message, bytes) else bytes(message)
                _debug_webrtc(f"automation_channel_rx bytes={len(data)}")
                await self._transport.feed(data)
            elif channel.label == ADB_CHANNEL_LABEL:
                self._handle_adb_channel_message(message if isinstance(message, bytes) else bytes(message))
            elif channel.label == CAMERA_CONTROL_CHANNEL_LABEL:
                self._handle_camera_control_message(message if isinstance(message, bytes) else bytes(message))

    def _create_adb_stream(self, local_id: int, shell_id: str | None = None) -> dict[str, Any]:
        return {
            "local_id": local_id,
            "shell_id": shell_id,
            "remote_id": None,
            "output": [],
            "waiters": [],
            "open": asyncio.Event(),
            "close": asyncio.Event(),
            "closed": False,
        }

    def _require_adb_shell_stream(self, shell_id: str) -> dict[str, Any]:
        stream = self._adb_shell_streams.get(shell_id)
        if not stream:
            raise RuntimeError(f"Unknown ADB shell {shell_id}")
        return stream

    def _send_adb_packet(self, command: int, arg0: int, arg1: int, payload: bytes = b"") -> None:
        channel = self._channels.get(ADB_CHANNEL_LABEL)
        if not channel or getattr(channel, "readyState", None) != "open":
            raise TelephortAutomationError("adb-channel is not open", "channel_not_open")
        header = bytearray(ADB_HEADER_SIZE)
        _set_u32le(header, 0, command)
        _set_u32le(header, 4, arg0)
        _set_u32le(header, 8, arg1)
        _set_u32le(header, 12, len(payload))
        _set_u32le(header, 16, sum(payload) & 0xFFFFFFFF)
        _set_u32le(header, 20, command ^ 0xFFFFFFFF)
        channel.send(bytes(header) + payload)

    def _handle_adb_channel_message(self, data: bytes) -> None:
        self._adb_receive_buffer.extend(data)
        while len(self._adb_receive_buffer) >= ADB_HEADER_SIZE:
            command = _get_u32le(self._adb_receive_buffer, 0)
            arg0 = _get_u32le(self._adb_receive_buffer, 4)
            arg1 = _get_u32le(self._adb_receive_buffer, 8)
            payload_len = _get_u32le(self._adb_receive_buffer, 12)
            checksum = _get_u32le(self._adb_receive_buffer, 16)
            magic = _get_u32le(self._adb_receive_buffer, 20)
            if command != ((magic ^ 0xFFFFFFFF) & 0xFFFFFFFF):
                self._adb_receive_buffer.clear()
                raise RuntimeError("Invalid ADB packet magic")
            if len(self._adb_receive_buffer) < ADB_HEADER_SIZE + payload_len:
                return
            payload = bytes(self._adb_receive_buffer[ADB_HEADER_SIZE:ADB_HEADER_SIZE + payload_len])
            del self._adb_receive_buffer[:ADB_HEADER_SIZE + payload_len]
            if (sum(payload) & 0xFFFFFFFF) != checksum:
                raise RuntimeError("ADB payload checksum mismatch")
            self._handle_adb_packet(command, arg0, arg1, payload)

    def _handle_adb_packet(self, command: int, arg0: int, arg1: int, payload: bytes) -> None:
        if command == ADB_COMMAND_CNXN:
            self._adb_connected.set()
        elif command == ADB_COMMAND_OKAY:
            stream = self._adb_streams.get(arg1)
            if stream:
                stream["remote_id"] = stream.get("remote_id") or arg0
                stream["open"].set()
        elif command == ADB_COMMAND_WRTE:
            stream = self._adb_streams.get(arg1)
            if stream:
                stream["remote_id"] = stream.get("remote_id") or arg0
                stream["output"].append(payload)
                for waiter in stream["waiters"]:
                    if not waiter.done():
                        waiter.set_result(None)
                stream["waiters"].clear()
                self._send_adb_packet(ADB_COMMAND_OKAY, stream["local_id"], stream["remote_id"])
        elif command == ADB_COMMAND_CLSE:
            stream = self._adb_streams.get(arg1)
            if stream:
                stream["remote_id"] = stream.get("remote_id") or arg0
                if not stream["closed"] and stream.get("remote_id") is not None:
                    self._send_adb_packet(ADB_COMMAND_CLSE, stream["local_id"], stream["remote_id"])
                self._finish_adb_stream(stream)

    def _finish_adb_stream(self, stream: dict[str, Any]) -> None:
        stream["closed"] = True
        stream["open"].set()
        stream["close"].set()
        self._adb_streams.pop(stream["local_id"], None)
        if stream.get("shell_id"):
            self._adb_shell_streams.pop(stream["shell_id"], None)
        for waiter in stream["waiters"]:
            if not waiter.done():
                waiter.set_result(None)
        stream["waiters"].clear()

    async def _send_camera_control_command(
        self,
        op: int,
        payload: bytes = b"",
        parser: Callable[[bytes], Any] | None = None,
    ) -> Any:
        await self.wait_for_data_channel(CAMERA_CONTROL_CHANNEL_LABEL)
        msg_id = self._next_camera_msg_id
        self._next_camera_msg_id += 1
        future = asyncio.get_running_loop().create_future()
        self._pending_camera_responses[msg_id] = future
        if parser:
            self._pending_camera_parsers[msg_id] = parser
        try:
            self._send_camera_frame(CAMERA_CONTROL_KIND_COMMAND, op, msg_id, payload)
        except Exception:
            self._pending_camera_responses.pop(msg_id, None)
            self._pending_camera_parsers.pop(msg_id, None)
            raise
        return await future

    def _send_camera_frame(self, kind: int, op: int, msg_id: int, payload: bytes = b"") -> None:
        channel = self._channels.get(CAMERA_CONTROL_CHANNEL_LABEL)
        if not channel or getattr(channel, "readyState", None) != "open":
            raise TelephortAutomationError("camera-control-channel is not open", "channel_not_open")
        channel.send(bytes([kind, op]) + msg_id.to_bytes(4, "big") + payload)

    def _handle_camera_control_message(self, data: bytes) -> None:
        if len(data) < 6 or data[0] != CAMERA_CONTROL_KIND_RESPONSE:
            return
        op = data[1]
        msg_id = int.from_bytes(data[2:6], "big")
        payload = data[6:]
        if op in {CAMERA_CONTROL_RESP_OK, CAMERA_CONTROL_RESP_ERROR}:
            future = self._pending_camera_responses.pop(msg_id, None)
            parser = self._pending_camera_parsers.pop(msg_id, None)
            if not future:
                return
            if op == CAMERA_CONTROL_RESP_OK:
                future.set_result(parser(payload) if parser else {})
            else:
                error, _ = _read_camera_string(payload, 0)
                future.set_exception(RuntimeError(error or "camera control error"))
            return
        if op in {CAMERA_CONTROL_RESP_CHUNK_OK, CAMERA_CONTROL_RESP_CHUNK_ERROR}:
            chunk_id = int.from_bytes(payload[:4], "big")
            future = self._pending_camera_responses.pop(f"{msg_id}:{chunk_id}", None)
            if not future:
                return
            if op == CAMERA_CONTROL_RESP_CHUNK_OK:
                future.set_result({})
            else:
                error, _ = _read_camera_string(payload, 4)
                future.set_exception(RuntimeError(error or "camera chunk error"))

    async def _connect_websocket(self) -> None:
        try:
            import websockets
        except ImportError as error:
            raise RuntimeError("Install telephort-sdk[webrtc] to use WebRTC automation") from error

        self.ws = await websockets.connect(self.signaling_url)
        await self._send_signaling(
            {
                "message_type": CONNECT_MESSAGE_TYPE,
                "device_id": self.device_id,
                "token": self.webrtc_token,
                "team_id": self.team_id,
            }
        )
        asyncio.create_task(self._websocket_reader())

    async def _websocket_reader(self) -> None:
        async for raw in self.ws:
            await self._handle_signaling_message(raw if isinstance(raw, str) else raw.decode("utf-8"))

    async def _handle_signaling_message(self, raw: str) -> None:
        message = json.loads(raw)
        if message.get("error"):
            raise RuntimeError(message["error"])
        if message.get("message_type") == "ping":
            await self._send_signaling({"message_type": "pong"})
            return
        if message.get("message_type") == CONFIG_MESSAGE_TYPE:
            self._ice_servers = message.get("ice_servers") if isinstance(message.get("ice_servers"), list) else []
            self._config_received.set()
            if self.pc:
                await self._send_request_offer()
            return
        if message.get("message_type") == DEVICE_INFO_MESSAGE_TYPE:
            self.device_info = message.get("device_info")
            return
        if message.get("message_type") != DEVICE_MESSAGE_TYPE or not message.get("payload"):
            return
        payload = message["payload"]
        if payload.get("type") == "offer":
            await self._handle_offer(payload)
        elif payload.get("type") == "answer":
            await self._handle_answer(payload)
        elif payload.get("type") == "ice-candidate":
            await self._handle_remote_ice_candidate(payload)
        elif payload.get("type") == "description" and isinstance(payload.get("description"), dict):
            self.device_info = payload["description"]

    async def _handle_offer(self, payload: dict[str, Any]) -> None:
        from aiortc import RTCSessionDescription

        await self.pc.setRemoteDescription(RTCSessionDescription(sdp=payload["sdp"], type="offer"))
        answer = await self.pc.createAnswer()
        await self.pc.setLocalDescription(answer)
        local_description = self.pc.localDescription or answer
        await self._send_signaling(
            {
                "message_type": FORWARD_MESSAGE_TYPE,
                "payload": {"type": "answer", "sdp": local_description.sdp},
            }
        )
        self._allow_ice = True
        await self._flush_pending_ice()

    async def _handle_answer(self, payload: dict[str, Any]) -> None:
        from aiortc import RTCSessionDescription

        await self.pc.setRemoteDescription(RTCSessionDescription(sdp=payload["sdp"], type="answer"))
        self._allow_ice = True
        await self._flush_pending_ice()

    async def _send_request_offer(self) -> None:
        await self._send_signaling(
            {
                "message_type": FORWARD_MESSAGE_TYPE,
                "payload": {"type": "request-offer", "ice_servers": self._ice_servers},
            }
        )

    async def _handle_remote_ice_candidate(self, payload: dict[str, Any]) -> None:
        candidate_value = payload.get("candidate")
        candidate_obj = candidate_value if isinstance(candidate_value, dict) else {}
        if isinstance(candidate_value, dict):
            candidate_value = candidate_value.get("candidate")
        if not candidate_value:
            return
        candidate_payload = {
            "candidate": candidate_value,
            "sdpMid": _read_ice_candidate_mid(payload),
            "sdpMLineIndex": _read_ice_candidate_mline_index(payload),
        }
        if _is_unusable_private_host_candidate(candidate_value):
            _debug_webrtc(f"skipping_private_host_candidate={_describe_ice_candidate(candidate_value)}")
            return
        _debug_webrtc(f"remote_candidate={_describe_ice_candidate(candidate_value)}")
        if not self._allow_ice:
            self._pending_ice.append(candidate_payload)
            return
        await self._add_remote_ice_candidate(candidate_payload)

    async def _add_remote_ice_candidate(self, payload: dict[str, Any]) -> None:
        from aiortc.sdp import candidate_from_sdp

        candidate = candidate_from_sdp(payload["candidate"].removeprefix("candidate:"))
        candidate.sdpMid = payload.get("sdpMid") or "0"
        candidate.sdpMLineIndex = payload.get("sdpMLineIndex")
        await self.pc.addIceCandidate(candidate)

    async def _flush_pending_ice(self) -> None:
        while self._pending_ice:
            payload = self._pending_ice.pop(0)
            await self._add_remote_ice_candidate(payload)

    async def _send_signaling(self, payload: dict[str, Any]) -> None:
        await self.ws.send(json.dumps(payload, separators=(",", ":")))

    async def _send_automation_frame(self, frame: bytes) -> None:
        channel = self._channels.get(AUTOMATION_CHANNEL_LABEL)
        if not channel or getattr(channel, "readyState", None) != "open":
            raise TelephortAutomationError("automation-channel is not open", "channel_not_open")
        _debug_webrtc(f"automation_channel_tx bytes={len(frame)}")
        channel.send(frame)

    async def _handle_automation_payload(self, msg_id: int, payload: bytes) -> None:
        _debug_webrtc(f"automation_payload_rx id={msg_id} bytes={len(payload)}")
        try:
            parsed = json.loads(payload.decode("utf-8"))
        except json.JSONDecodeError:
            _debug_webrtc(f"automation_payload_json_error id={msg_id}")
            return
        _debug_webrtc(f"automation_payload_parsed id={msg_id} type={parsed.get('type')} target={parsed.get('target')}")
        if parsed.get("type") == "evt":
            event = {"id": msg_id, "event": parsed.get("target"), "data": parsed.get("data") or {}}
            for listener in self._automation_listeners:
                listener(event)
            return
        if parsed.get("type") != "res":
            return
        pending = self._pending_requests.get(msg_id)
        if not pending:
            return
        _, future, timer, _ = pending
        timer.cancel()
        data = parsed.get("data") or {}
        if data.get("ok"):
            if not future.done():
                future.set_result(data.get("result") or {})
            return
        if not future.done():
            future.set_exception(TelephortAutomationError(data.get("message") or "automation request failed", data.get("code") or "automation_error", parsed))

    async def _handle_automation_peer_error(self, code: str, message: str, msg_id: int | None) -> None:
        if msg_id is None:
            return
        pending = self._pending_requests.get(msg_id)
        if not pending:
            return
        _, future, timer, _ = pending
        timer.cancel()
        if not future.done():
            future.set_exception(TelephortAutomationError(f"transport_error: {message or code}", "transport_error"))

    def _handle_automation_progress(self, msg_id: int) -> None:
        pending = self._pending_requests.get(msg_id)
        if not pending:
            return
        op, future, timer, idle_timeout = pending
        timer.cancel()
        loop = asyncio.get_running_loop()

        def on_timeout() -> None:
            self._pending_requests.pop(msg_id, None)
            if not future.done():
                future.set_exception(TelephortAutomationError(f"client_idle_timeout after {idle_timeout}s", "client_idle_timeout"))

        self._pending_requests[msg_id] = (op, future, loop.call_later(idle_timeout, on_timeout), idle_timeout)


def _set_u32le(buffer: bytearray, offset: int, value: int) -> None:
    buffer[offset:offset + 4] = (value & 0xFFFFFFFF).to_bytes(4, "little")


def _get_u32le(buffer: bytearray, offset: int) -> int:
    return int.from_bytes(buffer[offset:offset + 4], "little")


def _u32be(value: int) -> bytes:
    return value.to_bytes(4, "big")


def _encode_camera_string(value: str) -> bytes:
    encoded = value.encode("utf-8")
    return len(encoded).to_bytes(2, "big") + encoded


def _read_camera_string(payload: bytes, offset: int) -> tuple[str, int]:
    length = int.from_bytes(payload[offset:offset + 2], "big")
    start = offset + 2
    end = start + length
    return payload[start:end].decode("utf-8", errors="replace"), end


def _read_ice_candidate_mid(payload: dict[str, Any]) -> str | None:
    if isinstance(payload.get("sdpMid"), str):
        return payload["sdpMid"]
    candidate = payload.get("candidate")
    if isinstance(candidate, dict) and isinstance(candidate.get("sdpMid"), str):
        return candidate["sdpMid"]
    return None


def _read_ice_candidate_mline_index(payload: dict[str, Any]) -> int | None:
    if isinstance(payload.get("sdpMLineIndex"), int):
        return payload["sdpMLineIndex"]
    candidate = payload.get("candidate")
    if isinstance(candidate, dict) and isinstance(candidate.get("sdpMLineIndex"), int):
        return candidate["sdpMLineIndex"]
    return None


def _is_unusable_private_host_candidate(candidate: str) -> bool:
    parts = candidate.removeprefix("candidate:").split()
    if "typ" not in parts:
        return False
    type_index = parts.index("typ")
    if type_index + 1 >= len(parts) or parts[type_index + 1] != "host":
        return False
    if len(parts) < 5:
        return False
    try:
        address = ipaddress.ip_address(parts[4])
    except ValueError:
        return False
    return address.is_private or address.is_loopback or address.is_link_local


def _describe_ice_candidate(candidate: str) -> str:
    parts = candidate.removeprefix("candidate:").split()
    candidate_type = "unknown"
    protocol = "unknown"
    address = "unknown"
    if len(parts) >= 5:
        protocol = parts[2].lower()
        address = parts[4]
    if "typ" in parts:
        type_index = parts.index("typ")
        if type_index + 1 < len(parts):
            candidate_type = parts[type_index + 1]
    return f"{candidate_type}/{protocol}/{address}"


def _debug_webrtc(message: str) -> None:
    if os.environ.get("TELEPHORT_DEBUG_WEBRTC") == "1":
        print(f"[telephort-sdk][webrtc] {message}")


def _shell_escape(value: str) -> str:
    return "'" + value.replace("'", "'\\''") + "'"
