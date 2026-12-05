import { TelephortClient } from '../client.js';
const env = process.env;
async function main() {
    const baseUrl = requireEnv('TELEPHORT_BASE_URL', 'BASE_URL');
    const deviceId = requireEnv('TELEPHORT_DEVICE_ID', 'DEVICE_ID');
    const packageName = requireEnv('TELEPHORT_APP_PACKAGE', 'APP_PACKAGE');
    const activityName = readEnv('TELEPHORT_APP_ACTIVITY', 'APP_ACTIVITY');
    const teamId = readEnv('TELEPHORT_TEAM_ID', 'TEAM_ID');
    const signalingUrl = readEnv('TELEPHORT_SIGNALING_URL', 'SIGNALING_URL');
    const webrtcToken = readEnv('TELEPHORT_WEBRTC_TOKEN', 'WEBRTC_TOKEN');
    const accessToken = readEnv('TELEPHORT_ACCESS_TOKEN', 'ACCESS_TOKEN');
    const email = readEnv('TELEPHORT_EMAIL', 'EMAIL');
    const password = readEnv('TELEPHORT_PASSWORD', 'PASSWORD');
    const timeoutMs = Number(readEnv('TELEPHORT_TIMEOUT_MS', 'TIMEOUT_MS') ?? 30_000);
    const automationTimeoutMs = Number(readEnv('TELEPHORT_AUTOMATION_TIMEOUT_MS', 'AUTOMATION_TIMEOUT_MS') ?? 60_000);
    const runtime = await loadNodeWebRtcRuntime();
    const client = new TelephortClient({
        baseUrl,
        accessToken,
        teamId,
        signalingUrl,
        timeoutMs,
        webrtc: runtime,
    });
    if (!accessToken) {
        if (!email || !password) {
            throw new Error('Missing auth: set TELEPHORT_EMAIL and TELEPHORT_PASSWORD, or TELEPHORT_ACCESS_TOKEN');
        }
        const auth = await client.auth.login({ email, password });
        client.setAccessToken(auth.tokens.access_token);
        console.log(`logged in as ${auth.user.email}`);
    }
    const session = await client.connectDeviceAutomation(deviceId, {
        webrtcToken,
        signalingUrl,
        timeoutMs,
    });
    let closeSession = true;
    try {
        console.log(`connected device=${deviceId}`);
        await session.adb.initialize(timeoutMs);
        console.log('adb initialized');
        const command = buildLaunchCommand(packageName, activityName);
        const output = await session.adb.shell(command, timeoutMs);
        console.log(`launch command: ${command}`);
        if (output) {
            console.log(output);
        }
        const focus = await session.adb.shell("dumpsys window | grep -E 'mCurrentFocus|mFocusedApp|topResumedActivity' | head -n 10", timeoutMs);
        console.log('focus/window state:');
        console.log(focus || '(empty)');
        console.log(`open data channels before accessibility: ${formatChannelLabels(session.getOpenChannelLabels())}`);
        try {
            await session.waitForAutomationChannel(automationTimeoutMs);
        }
        catch (error) {
            console.error(`automation-channel did not open within ${automationTimeoutMs}ms`);
            console.error(`open data channels: ${formatChannelLabels(session.getOpenChannelLabels())}`);
            console.error('ADB launch succeeded; accessibility actions require automation-channel from the device host.');
            closeSession = false;
            throw new AutomationChannelUnavailableError(error);
        }
        console.log(`automation-channel opened; data channels: ${formatChannelLabels(session.getOpenChannelLabels())}`);
        const firstTree = await session.accessibility.tree(undefined, automationTimeoutMs);
        logTreeSummary('accessibility tree before tap', firstTree);
        const target = findTapTarget(firstTree.tree);
        if (!target) {
            console.log('no suitable accessibility node found to tap');
        }
        else {
            const point = centerPointFromAccessibilityBounds(target.bounds);
            console.log(`tapping accessibility node class=${target.className ?? '(unknown)'} text=${target.text ?? target.desc ?? '(empty)'} x=${point.x} y=${point.y}`);
            await session.actions.tap(point, automationTimeoutMs);
        }
        const secondTree = await session.accessibility.tree(undefined, automationTimeoutMs);
        logTreeSummary('accessibility tree after tap', secondTree);
    }
    finally {
        if (!closeSession) {
            console.log('skipping WebRTC close after missing automation-channel to avoid native wrtc teardown abort');
        }
        else if (readEnv('TELEPHORT_SKIP_CLOSE', 'SKIP_CLOSE') === '1') {
            console.log('leaving WebRTC session open because TELEPHORT_SKIP_CLOSE=1');
        }
        else {
            await sleep(250);
            session.close();
            await sleep(250);
        }
    }
}
class AutomationChannelUnavailableError extends Error {
    cause;
    constructor(cause) {
        super('automation-channel is unavailable on this device host');
        this.cause = cause;
        this.name = 'AutomationChannelUnavailableError';
    }
}
function logTreeSummary(label, tree) {
    const nodes = flattenTree(tree.tree);
    console.log(`${label}: pkg=${tree.pkg ?? '(unknown)'} windowId=${tree.windowId} nodes=${nodes.length}`);
    for (const node of nodes.slice(0, 10)) {
        const title = node.text || node.desc || node.viewId || node.className || node.nodeId;
        const flags = node.flags?.length ? ` flags=${node.flags.join(',')}` : '';
        console.log(`- ${title}${flags} bounds=${formatBounds(node.bounds)}`);
    }
}
function findTapTarget(root) {
    return flattenTree(root).find((node) => {
        const width = node.bounds.right - node.bounds.left;
        const height = node.bounds.bottom - node.bounds.top;
        const flags = new Set(node.flags ?? []);
        return width > 0 && height > 0 && (flags.has('clickable') || flags.has('focusable') || Boolean(node.text || node.desc));
    });
}
function flattenTree(root) {
    const out = [];
    const visit = (node) => {
        out.push(node);
        for (const child of node.children ?? []) {
            visit(child);
        }
    };
    visit(root);
    return out;
}
function centerPointFromAccessibilityBounds(bounds) {
    return {
        x: Math.trunc((bounds.left + bounds.right) / 4),
        y: Math.trunc((bounds.top + bounds.bottom) / 4),
    };
}
function formatBounds(bounds) {
    return `[${bounds.left},${bounds.top}][${bounds.right},${bounds.bottom}]`;
}
function formatChannelLabels(labels) {
    return labels.length ? labels.join(', ') : '(none)';
}
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
function buildLaunchCommand(packageName, activityName) {
    if (!activityName) {
        return `monkey -p ${shellEscape(packageName)} -c android.intent.category.LAUNCHER 1`;
    }
    const normalizedActivity = activityName.startsWith('.') ? `${packageName}${activityName}` : activityName;
    return `am start -W -n ${shellEscape(packageName)}/${shellEscape(normalizedActivity)}`;
}
async function loadNodeWebRtcRuntime() {
    const wsModule = (await import('ws'));
    const wrtcModule = (await import('@roamhq/wrtc'));
    const WebSocketCtor = (wsModule.default ?? wsModule.WebSocket);
    const RTCPeerConnectionCtor = wrtcModule.RTCPeerConnection ?? wrtcModule.default?.RTCPeerConnection;
    const RTCIceCandidateCtor = wrtcModule.RTCIceCandidate ?? wrtcModule.default?.RTCIceCandidate;
    if (!WebSocketCtor || !RTCPeerConnectionCtor || !RTCIceCandidateCtor) {
        throw new Error('Missing ws or @roamhq/wrtc runtime exports. Install SDK peer dependencies first.');
    }
    return {
        WebSocket: WebSocketCtor,
        RTCPeerConnection: RTCPeerConnectionCtor,
        RTCIceCandidate: RTCIceCandidateCtor,
    };
}
function requireEnv(...names) {
    const value = readEnv(...names);
    if (!value) {
        throw new Error(`Missing required env var: ${names.join(' or ')}`);
    }
    return value;
}
function readEnv(...names) {
    for (const name of names) {
        const value = env[name];
        if (value) {
            return value;
        }
    }
    return undefined;
}
function shellEscape(value) {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}
main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : error);
    if (error instanceof AutomationChannelUnavailableError && process.reallyExit) {
        process.reallyExit(2);
    }
    process.exitCode = 1;
});
//# sourceMappingURL=connect-launch-app.js.map