from __future__ import annotations

from typing import Any
from urllib.parse import quote, urlparse, urlunparse

from .device_automation_session import DeviceAutomationSession
from .http import HttpClient


class _AuthApi:
    def __init__(self, client: "TelephortClient") -> None:
        self._client = client

    def register(self, email: str, password: str, name: str) -> Any:
        return self._client.http.request("/auth/register", method="POST", body={"email": email, "password": password, "name": name}, requires_auth=False)

    def login(self, email: str, password: str, store_token: bool = True) -> Any:
        response = self._client.http.request("/auth/login", method="POST", body={"email": email, "password": password}, requires_auth=False)
        if store_token and isinstance(response, dict):
            token = ((response.get("tokens") or {}).get("access_token"))
            if token:
                self._client.set_access_token(token)
        return response

    def refresh_token(self, refresh_token: str, store_token: bool = True) -> Any:
        response = self._client.http.request("/auth/token/refresh", method="POST", body={"refresh_token": refresh_token}, requires_auth=False)
        if store_token and isinstance(response, dict):
            token = ((response.get("tokens") or {}).get("access_token"))
            if token:
                self._client.set_access_token(token)
        return response

    def verify_2fa_token(self, access_token: str, code: str) -> Any:
        return self._client.http.request("/auth/token/2fa/verify", method="POST", body={"access_token": access_token, "code": code}, requires_auth=False)


class _TeamsApi:
    def __init__(self, client: "TelephortClient") -> None:
        self._client = client

    def list_mine(self) -> Any:
        return self._client.http.request("/teams")

    def get(self, team_id: str) -> Any:
        return self._client.http.request(f"/teams/{quote(team_id)}")

    def get_api_key(self, team_id: str) -> Any:
        return self._client.http.request(f"/teams/{quote(team_id)}/api-key")

    def rotate_api_key(self, team_id: str) -> Any:
        return self._client.http.request(f"/teams/{quote(team_id)}/api-key/rotate", method="POST")

    def revoke_api_key(self, team_id: str) -> Any:
        return self._client.http.request(f"/teams/{quote(team_id)}/api-key", method="DELETE")


class _DevicesApi:
    def __init__(self, client: "TelephortClient") -> None:
        self._client = client

    def list(self, **params) -> Any:
        return self._client.http.request("/devices", params=params)

    def create(self, data: dict[str, Any]) -> Any:
        return self._client.http.request("/devices", method="POST", body=data)

    def get(self, device_id: str) -> Any:
        return self._client.http.request(f"/devices/{quote(device_id)}")

    def update(self, device_id: str, data: dict[str, Any]) -> Any:
        return self._client.http.request(f"/devices/{quote(device_id)}", method="PATCH", body=data)

    def start(self, device_id: str) -> Any:
        return self._client.http.request(f"/devices/{quote(device_id)}/start", method="POST")

    def stop(self, device_id: str) -> Any:
        return self._client.http.request(f"/devices/{quote(device_id)}/stop", method="POST")

    def restart(self, device_id: str) -> Any:
        return self._client.http.request(f"/devices/{quote(device_id)}/restart", method="POST")

    def delete(self, device_id: str) -> Any:
        return self._client.http.request(f"/devices/{quote(device_id)}", method="DELETE")

    def console_token(self, device_id: str) -> Any:
        return self._client.http.request(f"/devices/{quote(device_id)}/console/token", method="POST")

    def metrics(self, device_id: str, **params) -> Any:
        return self._client.http.request(f"/devices/{quote(device_id)}/metrics", params=params)


class _ProxiesApi:
    def __init__(self, client: "TelephortClient") -> None:
        self._client = client

    def list(self) -> Any:
        return self._client.http.request("/proxies")

    def create(self, data: dict[str, Any]) -> Any:
        return self._client.http.request("/proxies", method="POST", body=data)

    def update(self, proxy_id: str, data: dict[str, Any]) -> Any:
        return self._client.http.request(f"/proxies/{quote(proxy_id)}", method="PATCH", body=data)

    def delete(self, proxy_id: str) -> Any:
        return self._client.http.request(f"/proxies/{quote(proxy_id)}", method="DELETE")

    def check(self, proxy_id: str) -> Any:
        return self._client.http.request(f"/proxies/{quote(proxy_id)}/check", method="POST")

    def check_one_off(self, url: str, dns_ip: str | None = None) -> Any:
        return self._client.http.request("/proxies/check", method="POST", body={"url": url, "dns_ip": dns_ip})


class _WorkflowsApi:
    def __init__(self, client: "TelephortClient") -> None:
        self._client = client

    def list(self) -> Any:
        return self._client.http.request("/workflows")

    def get(self, workflow_id: str) -> Any:
        return self._client.http.request(f"/workflows/{quote(workflow_id)}")

    def create(self, data: dict[str, Any]) -> Any:
        return self._client.http.request("/workflows", method="POST", body=data)

    def update(self, workflow_id: str, data: dict[str, Any]) -> Any:
        return self._client.http.request(f"/workflows/{quote(workflow_id)}", method="PATCH", body=data)

    def delete(self, workflow_id: str) -> Any:
        return self._client.http.request(f"/workflows/{quote(workflow_id)}", method="DELETE")


class _FarmsApi:
    def __init__(self, client: "TelephortClient") -> None:
        self._client = client

    def list(self) -> Any:
        return self._client.http.request("/device-farms")

    def create(self, data: dict[str, Any]) -> Any:
        return self._client.http.request("/device-farms", method="POST", body=data)

    def delete(self, farm_id: str) -> Any:
        return self._client.http.request(f"/device-farms/{quote(farm_id)}", method="DELETE")

    def runs(self) -> Any:
        return self._client.http.request("/device-farm-runs")

    def run(self, farm_id: str, data: dict[str, Any]) -> Any:
        return self._client.http.request(f"/device-farms/{quote(farm_id)}/runs", method="POST", body=data)


class _McpApi:
    def __init__(self, client: "TelephortClient") -> None:
        self._client = client

    def call(self, body: Any, mcp_api_key: str) -> Any:
        return self._client.http.request(
            "/mcp",
            method="POST",
            body=body,
            requires_auth=False,
            headers={"Authorization": f"Bearer {mcp_api_key}", "Accept": "application/json, text/event-stream"},
        )

    def health(self) -> Any:
        return self._client.http.request("/mcp/health", requires_auth=False)


class TelephortClient:
    def __init__(
        self,
        base_url: str,
        access_token: str | None = None,
        team_id: str | None = None,
        signaling_url: str | None = None,
        timeout: float = 30.0,
    ) -> None:
        self.base_url = base_url
        self.signaling_url = signaling_url
        self.http = HttpClient(base_url, access_token=access_token, team_id=team_id, timeout=timeout)
        self.auth = _AuthApi(self)
        self.teams = _TeamsApi(self)
        self.devices = _DevicesApi(self)
        self.proxies = _ProxiesApi(self)
        self.workflows = _WorkflowsApi(self)
        self.farms = _FarmsApi(self)
        self.mcp = _McpApi(self)

    def set_access_token(self, access_token: str | None) -> None:
        self.http.set_access_token(access_token)

    def set_team_id(self, team_id: str | None) -> None:
        self.http.set_team_id(team_id)

    def request(self, path: str, **kwargs) -> Any:
        return self.http.request(path, **kwargs)

    async def connect_device_automation(
        self,
        device_id: str,
        signaling_url: str | None = None,
        webrtc_token: str | None = None,
        team_id: str | None = None,
        timeout: float = 20.0,
    ) -> DeviceAutomationSession:
        token = webrtc_token or self.devices.console_token(device_id)["webrtc_token"]
        session = DeviceAutomationSession(
            device_id=device_id,
            webrtc_token=token,
            signaling_url=signaling_url or self.signaling_url or infer_signaling_url(self.base_url),
            team_id=team_id or self.http.team_id,
            timeout=timeout,
        )
        await session.connect()
        return session


def infer_signaling_url(base_url: str) -> str:
    parsed = urlparse(base_url)
    scheme = "wss" if parsed.scheme == "https" else "ws"
    return urlunparse((scheme, parsed.netloc, "/ws/connect_client", "", "", ""))
