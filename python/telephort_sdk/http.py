from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from .errors import TelephortApiError


class HttpClient:
    def __init__(
        self,
        base_url: str,
        access_token: str | None = None,
        team_id: str | None = None,
        timeout: float = 30.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.access_token = access_token
        self.team_id = team_id
        self.timeout = timeout

    def set_access_token(self, access_token: str | None) -> None:
        self.access_token = access_token

    def set_team_id(self, team_id: str | None) -> None:
        self.team_id = team_id

    def request(
        self,
        path: str,
        method: str = "GET",
        params: dict[str, Any] | None = None,
        body: Any = None,
        headers: dict[str, str] | None = None,
        access_token: str | None = None,
        team_id: str | None = None,
        requires_auth: bool = True,
        timeout: float | None = None,
    ) -> Any:
        url = self._build_url(path, params)
        request_headers = {
            "Accept": "application/json",
            "User-Agent": "TelephortPythonSDK/0.1 (+https://telephort.com)",
            **(headers or {}),
        }
        if "Accept-Language" not in request_headers:
            request_headers["Accept-Language"] = "en-US,en;q=0.9"
        if body is not None and "Content-Type" not in request_headers:
            request_headers["Content-Type"] = "application/json"
        token = access_token if access_token is not None else self.access_token
        if requires_auth and token and "Authorization" not in request_headers:
            request_headers["Authorization"] = f"Bearer {token}"
        resolved_team_id = team_id if team_id is not None else self.team_id
        if resolved_team_id and "x-team-id" not in request_headers:
            request_headers["x-team-id"] = resolved_team_id

        data = None if body is None else json.dumps(body).encode("utf-8")
        request = urllib.request.Request(url, data=data, headers=request_headers, method=method)
        self._debug_request(method, url, request_headers, body)
        try:
            with urllib.request.urlopen(request, timeout=timeout or self.timeout) as response:
                response_body = response.read()
                if not response_body:
                    return None
                return self._parse_json(response_body)
        except urllib.error.HTTPError as error:
            response_body = error.read()
            parsed = self._parse_json(response_body) if response_body else None
            self._debug_response(error.code, parsed)
            message = (
                parsed.get("message")
                if isinstance(parsed, dict) and isinstance(parsed.get("message"), str)
                else error.reason
            )
            raise TelephortApiError(str(message), error.code, parsed) from error
        except urllib.error.URLError as error:
            raise TelephortApiError(str(error.reason), 0) from error

    def _build_url(self, path: str, params: dict[str, Any] | None) -> str:
        if path.startswith("http://") or path.startswith("https://"):
            base = path
        else:
            base = f"{self.base_url}{path if path.startswith('/') else '/' + path}"
        if not params:
            return base
        clean_params = {key: value for key, value in params.items() if value is not None}
        separator = "&" if "?" in base else "?"
        return f"{base}{separator}{urllib.parse.urlencode(clean_params)}"

    def _parse_json(self, raw: bytes) -> Any:
        text = raw.decode("utf-8")
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            return text

    def _debug_request(self, method: str, url: str, headers: dict[str, str], body: Any) -> None:
        if os.environ.get("TELEPHORT_DEBUG_HTTP") != "1":
            return
        safe_headers = {
            key: ("<redacted>" if key.lower() == "authorization" else value)
            for key, value in headers.items()
        }
        body_keys = sorted(body.keys()) if isinstance(body, dict) else None
        print(f"[telephort-sdk][http] {method} {url}")
        print(f"[telephort-sdk][http] headers={safe_headers}")
        if body_keys is not None:
            print(f"[telephort-sdk][http] body_keys={body_keys}")

    def _debug_response(self, status: int, body: Any) -> None:
        if os.environ.get("TELEPHORT_DEBUG_HTTP") != "1":
            return
        print(f"[telephort-sdk][http] response_status={status}")
        print(f"[telephort-sdk][http] response_body={body!r}")
