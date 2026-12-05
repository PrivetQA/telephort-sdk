# Telephort Python SDK

Python SDK for Telephort REST APIs and WebRTC automation data streams.

## Install

From the monorepo:

```bash
python -m pip install -e sdk/python
```

For WebRTC automation support:

```bash
python -m pip install -e 'sdk/python[webrtc]'
```

## REST API

```python
from telephort_sdk import TelephortClient

client = TelephortClient(
    base_url="https://demo.telephort.app/api",
    team_id="...",
)

client.auth.login("user@example.com", "password", store_token=True)

devices = client.devices.list()
print(devices["items"])
```

## WebRTC Automation

```python
import asyncio
from telephort_sdk import TelephortClient

async def main():
    client = TelephortClient(
        base_url="https://demo.telephort.app/api",
        team_id="...",
        signaling_url="wss://demo.telephort.app/ws/connect_client",
    )

    client.auth.login("user@example.com", "password", store_token=True)

    session = await client.connect_device_automation("device-id")
    await session.clipboard_set_text("hello")
    tree = await session.accessibility_tree()
    print(tree)
    await session.action_tap(x=120, y=320)
    await session.close()

asyncio.run(main())
```

Native WebRTC channel helpers are available for ADB and virtual camera control:

```python
await session.initialize_adb()
packages = await session.adb_shell("pm list packages")
await session.adb_push_file(b"hello", "/sdcard/hello.txt")

await session.upload_camera_file(video_bytes, "demo.y4m")
await session.set_camera_video_source("file", "demo.y4m")
camera_files = await session.list_camera_files()
```

Raw data channels are exposed too:

```python
await session.wait_for_data_channel("device-control")
await session.send_data_channel("device-control", b'{"type":"ping"}')
```

## Smoke Test: Connect And Launch App

```bash
TELEPHORT_BASE_URL=http://localhost:3000 \
TELEPHORT_EMAIL=user@example.com \
TELEPHORT_PASSWORD=... \
TELEPHORT_TEAM_ID=... \
TELEPHORT_DEVICE_ID=... \
TELEPHORT_APP_PACKAGE=com.android.settings \
python sdk/python/scripts/connect_launch_app.py
```

Optional: set `TELEPHORT_APP_ACTIVITY` to launch a specific activity with
`am start -W -n`; otherwise the script uses `monkey` for the launcher activity.
Set `TELEPHORT_ACCESS_TOKEN` instead of email/password to skip login.
After launch, the script waits for the native `automation-channel`, retrieves
the accessibility-service tree, taps a candidate accessibility node, and
retrieves the tree again. Set `TELEPHORT_AUTOMATION_TIMEOUT_SECONDS` if the
automation channel takes longer than the default 60 seconds to open.
