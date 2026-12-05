# Telephort TypeScript SDK

TypeScript SDK for Telephort REST APIs and WebRTC automation data streams.

## Install

This package is currently part of the Telephort monorepo:

```bash
yarn workspace @telephort/typescript-sdk build
```

Browser runtimes use native `fetch`, `WebSocket`, and `RTCPeerConnection`.
Node runtimes must pass compatible constructors, for example `ws` and
`@roamhq/wrtc`.

## REST API

```ts
import { TelephortClient } from '@telephort/typescript-sdk';

const telephort = new TelephortClient({
  baseUrl: 'https://demo.telephort.app/api',
  teamId: process.env.TELEPHORT_TEAM_ID,
});

const auth = await telephort.auth.login({
  email: process.env.TELEPHORT_EMAIL!,
  password: process.env.TELEPHORT_PASSWORD!,
});
telephort.setAccessToken(auth.tokens.access_token);

const devices = await telephort.devices.list();
await telephort.devices.start(devices.items[0].id);
```

## WebRTC Automation

```ts
import { TelephortClient } from '@telephort/typescript-sdk';
import WebSocket from 'ws';
import { RTCPeerConnection, RTCIceCandidate } from '@roamhq/wrtc';

const telephort = new TelephortClient({
  baseUrl: 'https://demo.telephort.app/api',
  teamId: process.env.TELEPHORT_TEAM_ID,
  signalingUrl: 'wss://demo.telephort.app/ws/connect_client',
  webrtc: { WebSocket, RTCPeerConnection, RTCIceCandidate },
});

const auth = await telephort.auth.login({
  email: process.env.TELEPHORT_EMAIL!,
  password: process.env.TELEPHORT_PASSWORD!,
});
telephort.setAccessToken(auth.tokens.access_token);

const session = await telephort.connectDeviceAutomation('device-id');
await session.clipboard.setText('hello');
const ui = await session.accessibility.tree();
await session.actions.tap({ x: 120, y: 320 });
session.close();
```

Native WebRTC channel helpers are available for ADB and virtual camera control:

```ts
await session.adb.initialize();
const packages = await session.adb.shell('pm list packages');
await session.adb.pushFile(new TextEncoder().encode('hello'), '/sdcard/hello.txt');

await session.camera.uploadFile(videoBytes, 'demo.y4m');
await session.camera.setVideoSource('file', 'demo.y4m');
const cameraFiles = await session.camera.listFiles();
```

File pushes use binary ADB SYNC with negotiated payload sizes and credit-based
writes when the device supports them; older devices use acknowledged writes.
`pushFile` accepts an `onProgress: ({ sent, total }) => void` callback. Camera
uploads use a bounded window and send-buffer backpressure in both Node and the
browser; `chunkSize` is an upper bound, capped to fit a 16 KiB WebRTC message.

Raw WebRTC data channels are also available:

```ts
session.onDataChannelMessage('automation-channel', (message) => {
  console.log('automation bytes', message);
});

await session.waitForDataChannel('device-control');
await session.sendDataChannel('device-control', JSON.stringify({ type: 'ping' }));
```

## Smoke Test: Connect And Launch App

```bash
TELEPHORT_BASE_URL=http://localhost:3000 \
TELEPHORT_EMAIL=user@example.com \
TELEPHORT_PASSWORD=... \
TELEPHORT_TEAM_ID=... \
TELEPHORT_DEVICE_ID=... \
TELEPHORT_APP_PACKAGE=com.android.settings \
yarn workspace @telephort/typescript-sdk smoke:launch-app
```

Optional: set `TELEPHORT_APP_ACTIVITY` to launch a specific activity with
`am start -W -n`; otherwise the script uses `monkey` for the launcher activity.
Set `TELEPHORT_ACCESS_TOKEN` instead of email/password to skip login.
After launch, the script waits for the native `automation-channel`, retrieves
the accessibility-service tree, taps a candidate accessibility node, and
retrieves the tree again. Set `TELEPHORT_AUTOMATION_TIMEOUT_MS` if the
automation channel takes longer than the default 60 seconds to open.

## Generic Requests

Every REST endpoint is available through `request()` even when a typed wrapper
has not been added yet:

```ts
const response = await telephort.request<{ items: unknown[] }>('/devices');
```
