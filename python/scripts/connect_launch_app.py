#!/usr/bin/env python3
from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from telephort_sdk import TelephortApiError, TelephortClient  # noqa: E402


async def main() -> None:
    base_url = require_env("TELEPHORT_BASE_URL", "BASE_URL")
    device_id = require_env("TELEPHORT_DEVICE_ID", "DEVICE_ID")
    package_name = require_env("TELEPHORT_APP_PACKAGE", "APP_PACKAGE")
    activity_name = read_env("TELEPHORT_APP_ACTIVITY", "APP_ACTIVITY")
    team_id = read_env("TELEPHORT_TEAM_ID", "TEAM_ID")
    signaling_url = read_env("TELEPHORT_SIGNALING_URL", "SIGNALING_URL")
    webrtc_token = read_env("TELEPHORT_WEBRTC_TOKEN", "WEBRTC_TOKEN")
    access_token = read_env("TELEPHORT_ACCESS_TOKEN", "ACCESS_TOKEN")
    email = read_env("TELEPHORT_EMAIL", "EMAIL")
    password = read_env("TELEPHORT_PASSWORD", "PASSWORD")
    timeout = float(read_env("TELEPHORT_TIMEOUT_SECONDS", "TIMEOUT_SECONDS") or "30")
    automation_timeout = float(read_env("TELEPHORT_AUTOMATION_TIMEOUT_SECONDS", "AUTOMATION_TIMEOUT_SECONDS") or "60")
    if read_env("TELEPHORT_DEBUG_AUTOMATION", "DEBUG_AUTOMATION") == "1":
        os.environ["TELEPHORT_DEBUG_WEBRTC"] = "1"

    print(f"base url: {base_url}")
    print(f"device id: {device_id}")
    if team_id:
        print(f"team id: {team_id}")
    if signaling_url:
        print(f"signaling url: {signaling_url}")
    if os.environ.get("TELEPHORT_DEBUG_WEBRTC") == "1":
        print("webrtc debug: enabled")

    client = TelephortClient(
        base_url=base_url,
        access_token=access_token,
        team_id=team_id,
        signaling_url=signaling_url,
        timeout=timeout,
    )

    if not access_token:
        if not email or not password:
            raise RuntimeError("Missing auth: set TELEPHORT_EMAIL and TELEPHORT_PASSWORD, or TELEPHORT_ACCESS_TOKEN")
        try:
            auth = client.auth.login(email, password, store_token=True)
        except TelephortApiError as error:
            if error.status == 403:
                raise RuntimeError(
                    f"Login returned 403 Forbidden from {base_url}/auth/login. "
                    f"Server body: {error.body!r}. "
                    "If the same env works in the TS SDK, rerun with TELEPHORT_DEBUG_HTTP=1 "
                    "and compare the printed URL/headers with the TS request."
                ) from error
            raise
        print(f"logged in as {auth['user']['email']}")

    session = await client.connect_device_automation(
        device_id,
        signaling_url=signaling_url,
        webrtc_token=webrtc_token,
        timeout=timeout,
    )

    try:
        print(f"connected device={device_id}")
        await session.initialize_adb(timeout)
        print("adb initialized")

        command = build_launch_command(package_name, activity_name)
        output = await session.adb_shell(command, timeout)
        print(f"launch command: {command}")
        if output:
            print(output)

        focus = await session.adb_shell(
            "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp|topResumedActivity' | head -n 10",
            timeout,
        )
        print("focus/window state:")
        print(focus or "(empty)")

        print(f"open data channels before accessibility: {format_channel_labels(session.get_open_channel_labels())}")
        try:
            await session.wait_for_automation_channel(automation_timeout)
        except Exception:
            print(f"automation-channel did not open within {automation_timeout:g}s", file=sys.stderr)
            print(f"open data channels: {format_channel_labels(session.get_open_channel_labels())}", file=sys.stderr)
            print(
                "ADB launch succeeded; accessibility actions require automation-channel from the device host.",
                file=sys.stderr,
            )
            raise
        print(f"automation-channel opened; data channels: {format_channel_labels(session.get_open_channel_labels())}")

        first_tree = await session.accessibility_tree(timeout=automation_timeout)
        log_tree_summary("accessibility tree before tap", first_tree)

        target = find_tap_target(first_tree["tree"])
        if not target:
            print("no suitable accessibility node found to tap")
        else:
            point = center_point_from_accessibility_bounds(target["bounds"])
            title = target.get("text") or target.get("desc") or "(empty)"
            print(
                f"tapping accessibility node class={target.get('className', '(unknown)')} "
                f"text={title} x={point['x']} y={point['y']}"
            )
            await session.action_tap(point["x"], point["y"])

        second_tree = await session.accessibility_tree(timeout=automation_timeout)
        log_tree_summary("accessibility tree after tap", second_tree)
    finally:
        await session.close()


def build_launch_command(package_name: str, activity_name: str | None) -> str:
    if not activity_name:
        return f"monkey -p {shell_escape(package_name)} -c android.intent.category.LAUNCHER 1"
    normalized_activity = f"{package_name}{activity_name}" if activity_name.startswith(".") else activity_name
    return f"am start -W -n {shell_escape(package_name)}/{shell_escape(normalized_activity)}"


def log_tree_summary(label: str, tree: dict) -> None:
    nodes = flatten_tree(tree["tree"])
    print(f"{label}: pkg={tree.get('pkg', '(unknown)')} windowId={tree.get('windowId')} nodes={len(nodes)}")
    for node in nodes[:10]:
        title = node.get("text") or node.get("desc") or node.get("viewId") or node.get("className") or node.get("nodeId")
        flags = f" flags={','.join(node.get('flags') or [])}" if node.get("flags") else ""
        print(f"- {title}{flags} bounds={format_bounds(node.get('bounds'))}")


def find_tap_target(root: dict) -> dict | None:
    for node in flatten_tree(root):
        bounds = normalize_bounds(node.get("bounds"))
        if not bounds:
            continue
        width = bounds["right"] - bounds["left"]
        height = bounds["bottom"] - bounds["top"]
        flags = set(node.get("flags") or [])
        if width > 0 and height > 0 and ("clickable" in flags or "focusable" in flags or node.get("text") or node.get("desc")):
            return {**node, "bounds": bounds}
    return None


def flatten_tree(root: dict) -> list[dict]:
    nodes: list[dict] = []

    def visit(node: dict) -> None:
        nodes.append(node)
        for child in node.get("children") or []:
            visit(child)

    visit(root)
    return nodes


def center_point_from_accessibility_bounds(bounds: dict) -> dict[str, int]:
    return {
        "x": int((bounds["left"] + bounds["right"]) / 4),
        "y": int((bounds["top"] + bounds["bottom"]) / 4),
    }


def format_bounds(bounds: object) -> str:
    normalized = normalize_bounds(bounds)
    if not normalized:
        return str(bounds)
    bounds = normalized
    return f"[{bounds['left']},{bounds['top']}][{bounds['right']},{bounds['bottom']}]"


def normalize_bounds(bounds: object) -> dict[str, int] | None:
    if isinstance(bounds, dict):
        if all(key in bounds for key in ("left", "top", "right", "bottom")):
            return {
                "left": int(bounds["left"]),
                "top": int(bounds["top"]),
                "right": int(bounds["right"]),
                "bottom": int(bounds["bottom"]),
            }
        if all(key in bounds for key in ("x", "y", "width", "height")):
            left = int(bounds["x"])
            top = int(bounds["y"])
            return {
                "left": left,
                "top": top,
                "right": left + int(bounds["width"]),
                "bottom": top + int(bounds["height"]),
            }
    if isinstance(bounds, (list, tuple)) and len(bounds) == 4:
        left, top, right, bottom = bounds
        return {"left": int(left), "top": int(top), "right": int(right), "bottom": int(bottom)}
    return None


def format_channel_labels(labels: list[str]) -> str:
    return ", ".join(labels) if labels else "(none)"


def require_env(*names: str) -> str:
    value = read_env(*names)
    if not value:
        raise RuntimeError(f"Missing required env var: {' or '.join(names)}")
    return value


def read_env(*names: str) -> str | None:
    for name in names:
        value = os.environ.get(name)
        if value:
            return value
    return None


def shell_escape(value: str) -> str:
    return "'" + value.replace("'", "'\\''") + "'"


if __name__ == "__main__":
    asyncio.run(main())
