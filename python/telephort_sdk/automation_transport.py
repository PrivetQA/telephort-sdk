from __future__ import annotations

import asyncio
import json
import struct
import time
from dataclasses import dataclass
from typing import Awaitable, Callable

from .errors import TelephortAutomationError

KIND_DATA = 0x01
KIND_APPROVE = 0x02
KIND_ERROR = 0x03
HEADER_SIZE = 21
MAX_FRAME = 50_000
MAX_PAYLOAD = MAX_FRAME - HEADER_SIZE
QUEUE_DEPTH = 20
APPROVE_TIMEOUT = 5.0
REASSEMBLY_TIMEOUT = 5.0
MAX_MSG_SIZE = 16 * 1024 * 1024


@dataclass
class Frame:
    kind: int
    msg_id: int
    total: int
    idx: int
    msg_size: int
    payload: bytes


class AutomationTransportEndpoint:
    def __init__(
        self,
        send_bytes: Callable[[bytes], Awaitable[None]],
        on_message: Callable[[int, bytes], Awaitable[None]],
        on_peer_error: Callable[[str, str, int | None], Awaitable[None]] | None = None,
        on_progress: Callable[[int], None] | None = None,
    ) -> None:
        self._send_bytes = send_bytes
        self._on_message = on_message
        self._on_peer_error = on_peer_error
        self._on_progress = on_progress
        self._approve_waiter: tuple[int, int, asyncio.Future[None]] | None = None
        self._rx: dict[int, dict] = {}
        self._send_lock = asyncio.Lock()
        self._closed = False

    async def close(self) -> None:
        self._closed = True
        if self._approve_waiter:
            _, _, future = self._approve_waiter
            if not future.done():
                future.set_exception(TelephortAutomationError("transport closed", "transport_closed"))
        self._rx.clear()

    async def send_message(self, msg_id: int, payload: bytes) -> None:
        if len(payload) > MAX_MSG_SIZE:
            raise TelephortAutomationError(f"payload too large: {len(payload)}", "payload_too_large")
        async with self._send_lock:
            total = 1 if not payload else (len(payload) + MAX_PAYLOAD - 1) // MAX_PAYLOAD
            offset = 0
            for idx in range(total):
                chunk = payload[offset : offset + MAX_PAYLOAD]
                offset += len(chunk)
                await self._send_bytes(encode_frame(Frame(KIND_DATA, msg_id, total, idx, len(payload), chunk)))
                await self._wait_for_approve(msg_id, idx)

    async def feed(self, data: bytes) -> None:
        frame = decode_frame(data)
        if not frame:
            return
        if frame.kind == KIND_DATA:
            await self._handle_data(frame)
        elif frame.kind == KIND_APPROVE:
            self._handle_approve(frame)
        elif frame.kind == KIND_ERROR:
            await self._handle_error(frame)

    async def gc(self) -> None:
        now = time.time()
        for msg_id, state in list(self._rx.items()):
            if now - state["last_chunk_at"] > REASSEMBLY_TIMEOUT:
                self._rx.pop(msg_id, None)

    async def _wait_for_approve(self, msg_id: int, idx: int) -> None:
        loop = asyncio.get_running_loop()
        future: asyncio.Future[None] = loop.create_future()
        self._approve_waiter = (msg_id, idx, future)
        try:
            await asyncio.wait_for(future, timeout=APPROVE_TIMEOUT)
        except asyncio.TimeoutError as error:
            if self._approve_waiter and self._approve_waiter[2] is future:
                self._approve_waiter = None
            raise TelephortAutomationError("approve_timeout", "approve_timeout") from error

    def _handle_approve(self, frame: Frame) -> None:
        if not self._approve_waiter:
            return
        msg_id, idx, future = self._approve_waiter
        if msg_id != frame.msg_id or idx != frame.idx:
            return
        self._approve_waiter = None
        if not future.done():
            future.set_result(None)

    async def _handle_data(self, frame: Frame) -> None:
        if frame.total < 1 or frame.idx >= frame.total:
            await self._send_error(frame.msg_id, "invalid_chunk_idx", f"idx={frame.idx} total={frame.total}")
            self._rx.pop(frame.msg_id, None)
            return
        if frame.msg_size > MAX_MSG_SIZE:
            await self._send_error(frame.msg_id, "payload_too_large", f"msgSize={frame.msg_size}")
            self._rx.pop(frame.msg_id, None)
            return
        state = self._rx.get(frame.msg_id)
        if not state:
            if frame.idx != 0:
                await self._send_error(frame.msg_id, "invalid_chunk_idx", f"first chunk has idx={frame.idx}")
                return
            if len(self._rx) >= QUEUE_DEPTH:
                await self._send_error(frame.msg_id, "queue_full", f"receiver inflight msgs = {len(self._rx)}")
                return
            state = {
                "total": frame.total,
                "msg_size": frame.msg_size,
                "written": 0,
                "parts": [b""] * frame.total,
                "next_idx": 0,
                "last_chunk_at": time.time(),
            }
            self._rx[frame.msg_id] = state
        if frame.idx != state["next_idx"] or frame.total != state["total"] or frame.msg_size != state["msg_size"]:
            await self._send_error(frame.msg_id, "invalid_chunk_idx", f"expected idx={state['next_idx']}")
            self._rx.pop(frame.msg_id, None)
            return
        state["parts"][frame.idx] = frame.payload
        state["written"] += len(frame.payload)
        state["next_idx"] += 1
        state["last_chunk_at"] = time.time()
        await self._send_bytes(encode_frame(Frame(KIND_APPROVE, frame.msg_id, 1, frame.idx, 0, b"")))
        if self._on_progress:
            self._on_progress(frame.msg_id)
        if state["next_idx"] == state["total"]:
            self._rx.pop(frame.msg_id, None)
            payload = b"".join(state["parts"])
            if len(payload) != state["msg_size"]:
                await self._send_error(frame.msg_id, "chunk_size_mismatch", f"got {len(payload)}")
                return
            await self._on_message(frame.msg_id, payload)

    async def _handle_error(self, frame: Frame) -> None:
        try:
            parsed = json.loads(frame.payload.decode("utf-8"))
        except json.JSONDecodeError:
            parsed = {}
        code = parsed.get("code") or "unknown"
        message = parsed.get("message") or ""
        ref_msg_id = frame.msg_id or parsed.get("msgId")
        if ref_msg_id:
            self._rx.pop(ref_msg_id, None)
        if self._approve_waiter and self._approve_waiter[0] == ref_msg_id:
            _, _, future = self._approve_waiter
            self._approve_waiter = None
            if not future.done():
                future.set_exception(TelephortAutomationError(f"peer ERROR: {code}", code))
        if self._on_peer_error:
            await self._on_peer_error(code, message, ref_msg_id)

    async def _send_error(self, msg_id: int, code: str, message: str) -> None:
        payload = json.dumps({"code": code, "message": message, "msgId": msg_id}).encode("utf-8")
        await self._send_bytes(encode_frame(Frame(KIND_ERROR, msg_id, 1, 0, len(payload), payload)))


def encode_frame(frame: Frame) -> bytes:
    return struct.pack(
        "<BQHHII",
        frame.kind,
        frame.msg_id,
        frame.total,
        frame.idx,
        frame.msg_size,
        len(frame.payload),
    ) + frame.payload


def decode_frame(data: bytes) -> Frame | None:
    if len(data) < HEADER_SIZE:
        return None
    kind, msg_id, total, idx, msg_size, payload_len = struct.unpack("<BQHHII", data[:HEADER_SIZE])
    if payload_len > MAX_PAYLOAD or len(data) < HEADER_SIZE + payload_len:
        return None
    return Frame(kind, msg_id, total, idx, msg_size, data[HEADER_SIZE : HEADER_SIZE + payload_len])
