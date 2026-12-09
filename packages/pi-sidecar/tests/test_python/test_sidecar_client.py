"""Tests for pi_sidecar_client with mocked responses and a local HTTP request test."""

import asyncio
import json
import logging
import os
import subprocess
import sys
from collections.abc import AsyncIterator, Generator, Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from time import perf_counter
from typing import Any, get_type_hints
from unittest.mock import AsyncMock, patch
from urllib.parse import quote

import httpx
import pytest

import pi_sidecar_client
from pi_sidecar_client import (
    THINKING_LEVELS,
    AIResult,
    AITokenUsage,
    ProviderDiscovery,
    RecordingState,
    SidecarClient,
    _map_provider_model,
    _redact_api_key,
    call_ai,
    call_ai_once,
    check_sidecar_available,
    get_sidecar_client,
    list_models,
    run_parallel_with_limit,
    set_usage_recorder,
)


@contextmanager
def session_server() -> Generator[tuple[str, list[dict]], None, None]:
    received: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            received.append({
                "path": self.path,
                "body": json.loads(self.rfile.read(int(self.headers["Content-Length"]))),
            })
            body = b'{"session_id":"sess-key"}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", received
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@contextmanager
def provider_server() -> Generator[tuple[str, list[str]], None, None]:
    received: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            received.append(self.path)
            if self.path != "/providers":
                self.send_error(404)
                return
            body = json.dumps({
                "providers": [
                    {"provider": "google", "supportsSessionApiKey": True},
                    {"provider": "google-vertex-claude", "supportsSessionApiKey": False},
                ]
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", received
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@contextmanager
def recording_server() -> Generator[tuple[str, list[str]], None, None]:
    """Serves GET /transcripts/recording for the #935 client tests."""
    received: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            received.append(self.path)
            if self.path != "/transcripts/recording":
                self.send_error(404)
                return
            body = json.dumps({"enabled": False, "source": "env"}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", received
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@contextmanager
def key_models_server(
    status: int = 200, *, listing_supported: bool = True, empty: bool = False
) -> Generator[tuple[str, list[dict]], None, None]:
    received: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            request_body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            received.append({
                "path": self.path,
                "body": request_body,
                "authorization": self.headers.get("Authorization"),
            })
            key = request_body["api_key"]
            body = json.dumps(
                {
                    "models": [] if empty else [{"id": "key-only-839", "provider": "openai"}],
                    "modelListingSupported": listing_supported,
                }
                if status == 200
                else {"error": f"unauthorized {key} {quote(key, safe='')} {json.dumps(key)[1:-1]}"}
            ).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", received
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


# ---------------------------------------------------------------------------
# 1. Provider mapping
# ---------------------------------------------------------------------------


class TestProviderMapping:
    def test_map_provider_model_claude(self) -> None:
        provider, model = _map_provider_model("claude", "claude-sonnet-4-20250514")
        assert provider == "google-vertex-claude"
        assert model == "claude-sonnet-4-20250514"

    def test_map_provider_model_gemini(self) -> None:
        provider, model = _map_provider_model("gemini", "gemini-2.5-pro")
        assert provider == "google"
        assert model == "gemini-2.5-pro"

    def test_map_provider_model_unknown(self) -> None:
        provider, model = _map_provider_model("openai", "gpt-4")
        assert provider == "openai"
        assert model == "gpt-4"


# ---------------------------------------------------------------------------
# 2. Dataclass defaults
# ---------------------------------------------------------------------------


class TestDataclasses:
    def test_ai_result_defaults(self) -> None:
        result = AIResult(success=True, text="hello")
        assert result.success is True
        assert result.text == "hello"
        assert result.usage is None
        assert result.session_id is None
        assert result.replayed is False

    def test_ai_result_positional_order_unchanged(self) -> None:
        """replayed was appended, so existing positional calls keep their meaning."""
        usage = AITokenUsage(input_tokens=10)
        result = AIResult(True, "hello", usage, "sess-1", None, 200, "stop")
        assert result.success is True
        assert result.text == "hello"
        assert result.usage is usage
        assert result.session_id == "sess-1"
        assert result.error is None
        assert result.status_code == 200
        assert result.stop_reason == "stop"
        assert result.replayed is False

    def test_ai_token_usage_defaults(self) -> None:
        usage = AITokenUsage()
        assert usage.input_tokens == 0
        assert usage.output_tokens == 0
        assert usage.cache_read_tokens == 0
        assert usage.cache_write_tokens == 0
        assert usage.cost_usd is None
        assert usage.duration_ms is None
        assert usage.provider == ""
        assert usage.model == ""
        assert usage.session_id == ""
        assert usage.cost_partial is False

    def test_ai_token_usage_positional_order_unchanged(self) -> None:
        """cost_partial was appended, so existing positional calls keep their meaning."""
        usage = AITokenUsage(1, 2, 3, 4, 0.5, 150, "openrouter", "some-model", "sess-9")
        assert usage.input_tokens == 1
        assert usage.output_tokens == 2
        assert usage.cache_read_tokens == 3
        assert usage.cache_write_tokens == 4
        assert usage.cost_usd == 0.5
        assert usage.duration_ms == 150, "a duration passed positionally must not land on cost_partial"
        assert usage.provider == "openrouter"
        assert usage.model == "some-model"
        assert usage.session_id == "sess-9"
        assert usage.cost_partial is False, "the appended flag defaults to complete"


# ---------------------------------------------------------------------------
# 3. SidecarClient methods (mock HTTP)
# ---------------------------------------------------------------------------


def _mock_response(
    status_code: int = 200,
    json_data: dict | list | None = None,
    headers: dict[str, str] | None = None,
) -> httpx.Response:
    """Build a fake httpx.Response."""
    return httpx.Response(
        status_code=status_code,
        json=json_data if json_data is not None else {},
        headers=headers,
        request=httpx.Request("GET", "http://test"),
    )


class TestSidecarClient:
    @pytest.fixture()
    def client(self) -> SidecarClient:
        return SidecarClient(base_url="http://localhost:9100")

    # -- health --
    async def test_client_health(self, client: SidecarClient) -> None:
        mock_resp = _mock_response(200, {"status": "ok"})
        client._client.get = AsyncMock(return_value=mock_resp)

        result = await client.health()
        assert result == {"status": "ok"}
        client._client.get.assert_awaited_once_with("/health")

    # -- get_models --
    async def test_client_get_models(self, client: SidecarClient) -> None:
        models = [{"id": "m1", "provider": "google"}, {"id": "m2", "provider": "google-vertex-claude"}]
        mock_resp = _mock_response(200, {"models": models})
        client._client.get = AsyncMock(return_value=mock_resp)

        result = await client.get_models()
        assert result == models
        client._client.get.assert_awaited_once_with("/models")

    # -- key-scoped models --
    async def test_get_models_for_api_key_posts_credentials_only_in_body(self) -> None:
        key = 'synthetic-"\\/839'  # pragma: allowlist secret — test sentinel
        with key_models_server() as (url, received):
            async with SidecarClient(base_url=url) as client:
                with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
                    result = await client.get_models_for_api_key("openai", key)
        assert result == {"models": [{"id": "key-only-839", "provider": "openai"}], "modelListingSupported": True}
        assert received == [
            {
                "path": "/models/for-api-key",
                "body": {"provider": "openai", "api_key": key},
                "authorization": None,
            }
        ]
        assert all(part not in str(log_debug.call_args_list) for part in (key, quote(key, safe="")))

    @pytest.mark.parametrize("supported", [True, False])
    async def test_get_models_for_api_key_preserves_empty_listing_capability(self, supported: bool) -> None:
        with key_models_server(listing_supported=supported, empty=True) as (url, received):
            async with SidecarClient(base_url=url) as client:
                result = await client.get_models_for_api_key(
                    "openai" if supported else "custom-no-list-839", "synthetic-key"
                )
        assert result == {"models": [], "modelListingSupported": supported}
        assert received[0]["body"]["api_key"] == "synthetic-key"  # pragma: allowlist secret — test sentinel

    async def test_get_models_for_api_key_raises_sanitized_error_without_logging_key(self) -> None:
        key = "synthetic-denied-839"  # pragma: allowlist secret — test sentinel
        with key_models_server(401) as (url, received):
            async with SidecarClient(base_url=url) as client:
                with (
                    patch.object(pi_sidecar_client.logger, "debug") as log_debug,
                    patch.object(pi_sidecar_client.logger, "error") as log_error,
                ):
                    with pytest.raises(RuntimeError, match="HTTP 401") as exc_info:
                        await client.get_models_for_api_key("openai", key)
        assert received[0]["body"]["api_key"] == key
        for variant in (key, quote(key, safe=""), json.dumps(key)[1:-1]):
            assert variant not in str(log_debug.call_args_list)
            assert variant not in str(log_error.call_args_list)
            assert variant not in str(exc_info.value)

    @pytest.mark.parametrize(
        ("body", "case"),
        [
            (b'{"models":', "malformed-json"),
            (b"null", "null-response"),
            (b"[]", "array-response"),
            (b'"synthetic-denied-839"', "string-response"),
            (b"{}", "missing-fields"),
            (b'{"models": []}', "missing-capability"),
            (b'{"modelListingSupported": true}', "missing-models"),
            (b'{"models": null, "modelListingSupported": true}', "null-models"),
            (b'{"models": {}, "modelListingSupported": true}', "object-models"),
            (b'{"models": "synthetic-denied-839", "modelListingSupported": true}', "string-models"),
            (b'{"models": [null], "modelListingSupported": true}', "null-model-record"),
            (b'{"models": [[], {}], "modelListingSupported": true}', "array-model-record"),
            (b'{"models": [], "modelListingSupported": 1}', "numeric-capability"),
            (b'{"models": [], "modelListingSupported": null}', "null-capability"),
            (b'{"models": [], "modelListingSupported": "true"}', "string-capability"),
        ],
        ids=lambda value: value if isinstance(value, str) else None,
    )
    async def test_get_models_for_api_key_rejects_invalid_response(self, body: bytes, case: str) -> None:
        response = httpx.Response(200, content=body, request=httpx.Request("POST", "http://test/models/for-api-key"))
        async with SidecarClient(base_url="http://localhost:9100") as client:
            client._client.post = AsyncMock(return_value=response)
            with pytest.raises(RuntimeError) as exc_info:
                await client.get_models_for_api_key("openai", "synthetic-denied-839")
        assert str(exc_info.value) == "Sidecar API key model discovery returned invalid response", case

    async def test_get_models_for_api_key_invalid_response_suppresses_exception_chain(
        self, client: SidecarClient
    ) -> None:
        response = httpx.Response(
            200, content=b'{"models":', request=httpx.Request("POST", "http://test/models/for-api-key")
        )
        client._client.post = AsyncMock(return_value=response)
        with pytest.raises(RuntimeError) as exc_info:
            await client.get_models_for_api_key("openai", "synthetic-denied-839")
        assert exc_info.value.__cause__ is None

    async def test_get_models_for_api_key_invalid_response_hides_key(self, client: SidecarClient) -> None:
        key = "synthetic-denied-839"  # pragma: allowlist secret — test sentinel
        response = httpx.Response(
            200, content=json.dumps(key).encode(), request=httpx.Request("POST", "http://test/models/for-api-key")
        )
        client._client.post = AsyncMock(return_value=response)
        with (
            patch.object(pi_sidecar_client.logger, "debug") as log_debug,
            patch.object(pi_sidecar_client.logger, "error") as log_error,
        ):
            with pytest.raises(RuntimeError) as exc_info:
                await client.get_models_for_api_key("openai", key)
        assert key not in str(exc_info.value)
        assert key not in str(log_debug.call_args_list)
        assert key not in str(log_error.call_args_list)

    # -- get_providers --
    async def test_client_get_providers_returns_records(self) -> None:
        with provider_server() as (url, _):
            async with SidecarClient(base_url=url) as client:
                assert await client.get_providers() == [
                    {"provider": "google", "supportsSessionApiKey": True},
                    {"provider": "google-vertex-claude", "supportsSessionApiKey": False},
                ]

    def test_client_get_providers_public_return_type_schema(self) -> None:
        assert get_type_hints(SidecarClient.get_providers)["return"] == list[ProviderDiscovery]
        assert ProviderDiscovery.__annotations__ == {"provider": str, "supportsSessionApiKey": bool}

    async def test_client_get_providers_requests_endpoint(self) -> None:
        with provider_server() as (url, received):
            async with SidecarClient(base_url=url) as client:
                await client.get_providers()
        assert received == ["/providers"]

    async def test_client_get_providers_logs_count(self) -> None:
        with provider_server() as (url, _):
            async with SidecarClient(base_url=url) as client:
                with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
                    await client.get_providers()
        assert ("Fetched %d providers from sidecar", 2) in [call.args for call in log_debug.call_args_list]

    async def test_client_get_providers_empty(self, client: SidecarClient) -> None:
        client._client.get = AsyncMock(return_value=_mock_response(200, {"providers": []}))
        assert await client.get_providers() == []

    async def test_client_get_providers_raises_on_http_error(self, client: SidecarClient) -> None:
        client._client.get = AsyncMock(return_value=_mock_response(503, {"error": "unavailable"}))
        with pytest.raises(httpx.HTTPStatusError) as exc_info:
            await client.get_providers()
        assert exc_info.value.response.status_code == 503

    # -- recording toggle (#935) --
    async def test_client_get_recording_returns_state(self) -> None:
        with recording_server() as (url, _):
            async with SidecarClient(base_url=url) as client:
                assert await client.get_recording() == {"enabled": False, "source": "env"}

    def test_client_recording_public_return_type_schema(self) -> None:
        assert get_type_hints(SidecarClient.get_recording)["return"] == RecordingState
        assert set(RecordingState.__annotations__) == {"enabled", "source"}
        assert all(
            get_type_hints(getattr(SidecarClient, method))["return"] == RecordingState
            for method in ("get_recording", "set_recording", "reset_recording")
        )

    async def test_client_set_recording_posts_override(self, client: SidecarClient) -> None:
        client._client.post = AsyncMock(return_value=_mock_response(200, {"enabled": True, "source": "override"}))
        assert await client.set_recording(True) == {"enabled": True, "source": "override"}
        client._client.post.assert_awaited_once_with("/transcripts/recording", json={"enabled": True})

    async def test_client_reset_recording_posts_reset(self, client: SidecarClient) -> None:
        client._client.post = AsyncMock(return_value=_mock_response(200, {"enabled": False, "source": "env"}))
        assert await client.reset_recording() == {"enabled": False, "source": "env"}
        client._client.post.assert_awaited_once_with("/transcripts/recording/reset")

    async def test_client_get_recording_hits_endpoint(self) -> None:
        with recording_server() as (url, received):
            async with SidecarClient(base_url=url) as client:
                await client.get_recording()
        assert received == ["/transcripts/recording"]

    # -- get_model_provider_status --
    async def test_client_get_model_provider_status(self, client: SidecarClient) -> None:
        # Matches the real sidecar's camelCase ProviderStatus shape (src/sessions.ts).
        status = {
            "provider": "google",
            "registered": True,
            "modelCount": 12,
            "authStatus": {"configured": True},
            "authCheck": {"ok": True},
        }
        mock_resp = _mock_response(200, status)
        client._client.get = AsyncMock(return_value=mock_resp)

        result = await client.get_model_provider_status("google")
        assert result == status
        client._client.get.assert_awaited_once_with("/models/google/status")

    # -- get_model_provider_status URL-encodes the provider id --
    async def test_client_get_model_provider_status_url_encodes_provider(self, client: SidecarClient) -> None:
        status = {
            "provider": "google-vertex-claude",
            "registered": True,
            "modelCount": 3,
            "authStatus": {"configured": True},
            "authCheck": None,
        }
        mock_resp = _mock_response(200, status)
        client._client.get = AsyncMock(return_value=mock_resp)

        result = await client.get_model_provider_status("google-vertex-claude")
        assert result == status
        client._client.get.assert_awaited_once_with("/models/google-vertex-claude/status")

    async def test_client_get_model_provider_status_encodes_special_characters(self, client: SidecarClient) -> None:
        """Provider ids with reserved URL characters must not alter the request path."""
        status = {
            "provider": "weird/provider",
            "registered": True,
            "modelCount": 0,
            "authStatus": None,
            "authCheck": None,
        }
        mock_resp = _mock_response(200, status)
        client._client.get = AsyncMock(return_value=mock_resp)

        await client.get_model_provider_status("weird/provider")
        client._client.get.assert_awaited_once_with("/models/weird%2Fprovider/status")

    async def test_client_get_model_provider_status_raises_on_unregistered_404(self, client: SidecarClient) -> None:
        """Unregistered providers return HTTP 404 from the sidecar."""
        body = {
            "error": "Provider 'missing-provider' is not registered",
            "provider": "missing-provider",
            "registered": False,
            "modelCount": 0,
            "authStatus": None,
            "authCheck": None,
        }
        mock_resp = _mock_response(404, body)
        client._client.get = AsyncMock(return_value=mock_resp)

        with pytest.raises(httpx.HTTPStatusError) as exc_info:
            await client.get_model_provider_status("missing-provider")
        assert exc_info.value.response.status_code == 404

    # -- create_session --
    async def test_client_create_session(self, client: SidecarClient, tmp_path: Path) -> None:
        mock_resp = _mock_response(200, {"session_id": "sess-123"})
        client._client.post = AsyncMock(return_value=mock_resp)

        sid = await client.create_session(
            provider="claude",
            model="claude-sonnet-4-20250514",
            system_prompt="Be helpful",
            cwd=str(tmp_path),
        )
        assert sid == "sess-123"

        # Verify provider mapping was applied in the request body
        call_kwargs = client._client.post.call_args
        body = call_kwargs.kwargs["json"]
        assert body["provider"] == "google-vertex-claude"
        assert body["model"] == "claude-sonnet-4-20250514"

    @pytest.mark.parametrize("api_key", [None, "synthetic-session-key"])
    async def test_create_session_serializes_optional_api_key(self, api_key: str | None) -> None:
        with session_server() as (url, received):
            async with SidecarClient(base_url=url) as client:
                assert (
                    await client.create_session(provider="gemini", model="flash", system_prompt="hi", api_key=api_key)
                    == "sess-key"
                )

        assert len(received) == 1
        assert received[0]["path"] == "/sessions"
        body = received[0]["body"]
        assert body["provider"] == "google"
        assert body["model"] == "flash"
        assert body.get("api_key") == api_key
        assert ("api_key" in body) is (api_key is not None)

    async def test_create_session_http_failure_hides_key(self, client: SidecarClient) -> None:
        key = "synthetic-secret-key"
        client._client.post = AsyncMock(return_value=_mock_response(400, {"error": key}))

        with patch.object(pi_sidecar_client.logger, "error") as log_error:
            with pytest.raises(RuntimeError) as exc_info:
                await client.create_session(provider="google", model="flash", system_prompt="hi", api_key=key)

        assert key not in str(exc_info.value)
        assert key not in str(log_error.call_args_list)

    @pytest.mark.parametrize("encoding", ["raw", "json", "url", "unicode"])
    async def test_create_session_preserves_sanitized_http_error(self, client: SidecarClient, encoding: str) -> None:
        key = 'séc-ret"'
        variants = {
            "raw": key,
            "json": json.dumps(key)[1:-1],
            "url": quote(key, safe="").lower(),
            "unicode": json.dumps(key, ensure_ascii=True)[1:-1].replace("00e9", "00E9"),
        }
        secret = variants[encoding]
        client._client.post = AsyncMock(return_value=_mock_response(422, {"error": f"Unsupported model: {secret}"}))

        with patch.object(pi_sidecar_client.logger, "error") as log_error:
            with pytest.raises(RuntimeError) as exc_info:
                await client.create_session(provider="google", model="flash", system_prompt="hi", api_key=key)

        assert str(exc_info.value) == "Sidecar session creation failed (HTTP 422): Unsupported model: [redacted]"
        assert secret not in str(exc_info.value)
        assert secret not in str(log_error.call_args_list)

    async def test_create_session_redacts_mixed_json_error_and_log(self, client: SidecarClient) -> None:
        key = 'a"é'
        mixed = 'a\\"é'
        client._client.post = AsyncMock(return_value=_mock_response(422, {"error": f"Unsupported model: {mixed}"}))

        with patch.object(pi_sidecar_client.logger, "error") as log_error:
            with pytest.raises(RuntimeError) as exc_info:
                await client.create_session(provider="google", model="flash", system_prompt="hi", api_key=key)

        assert str(exc_info.value) == "Sidecar session creation failed (HTTP 422): Unsupported model: [redacted]"
        assert mixed not in str(log_error.call_args_list)
        assert key not in str(log_error.call_args_list)

    async def test_create_session_rejects_unpaired_surrogate_before_http(self, client: SidecarClient) -> None:
        client._client.post = AsyncMock()
        with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
            with pytest.raises(ValueError, match="Invalid api_key: unpaired Unicode surrogate"):
                key = "a\ud800b"  # pragma: allowlist secret — malformed test sentinel
                await client.create_session(provider="google", model="flash", system_prompt="hi", api_key=key)
        client._client.post.assert_not_awaited()
        log_debug.assert_called_once_with("API key validation: outcome=%s", "malformed")
        assert key not in str(log_debug.call_args_list)

    @pytest.mark.parametrize("key", ["", "   ", "\u00a0\ufeff\u2003"])
    async def test_create_session_rejects_blank_key_before_http(self, client: SidecarClient, key: str) -> None:
        client._client.post = AsyncMock()
        with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
            with pytest.raises(ValueError, match="Invalid api_key: blank"):
                await client.create_session(provider="google", model="flash", system_prompt="hi", api_key=key)
        client._client.post.assert_not_awaited()
        log_debug.assert_called_once_with("API key validation: outcome=%s", "blank")
        if key:
            assert key not in str(log_debug.call_args_list)

    async def test_create_session_accepts_js_nonwhitespace_c1_control(self, client: SidecarClient) -> None:
        key = "\u0085"  # Python strip removes this; JavaScript trim does not.
        client._client.post = AsyncMock(return_value=_mock_response(200, {"session_id": "sess-key"}))
        with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
            assert await client.create_session(provider="google", model="flash", system_prompt="hi", api_key=key)
        assert client._client.post.call_args.kwargs["json"]["api_key"] == key
        assert ("API key validation: outcome=%s", "accepted") in [call.args for call in log_debug.call_args_list]
        assert key not in str(log_debug.call_args_list)

    async def test_create_session_accepts_maximum_key(self, client: SidecarClient) -> None:
        key = "x" * 1024
        client._client.post = AsyncMock(return_value=_mock_response(200, {"session_id": "sess-key"}))
        assert (
            await client.create_session(provider="google", model="flash", system_prompt="hi", api_key=key) == "sess-key"
        )
        assert client._client.post.call_args.kwargs["json"]["api_key"] == key

    async def test_create_session_accepts_512_astral_characters(self, client: SidecarClient) -> None:
        key = "😀" * 512
        client._client.post = AsyncMock(return_value=_mock_response(200, {"session_id": "sess-key"}))
        assert (
            await client.create_session(provider="google", model="flash", system_prompt="hi", api_key=key) == "sess-key"
        )
        assert client._client.post.call_args.kwargs["json"]["api_key"] == key

    @pytest.mark.parametrize("length", [1025, 100_000])
    async def test_create_session_rejects_oversized_key(self, client: SidecarClient, length: int) -> None:
        client._client.post = AsyncMock()
        with pytest.raises(ValueError, match="Invalid api_key: exceeds 1024 characters"):
            await client.create_session(provider="google", model="flash", system_prompt="hi", api_key="x" * length)
        client._client.post.assert_not_awaited()

    async def test_create_session_omits_huge_http_error(self, client: SidecarClient) -> None:
        key = "private-key"
        client._client.post = AsyncMock(return_value=_mock_response(422, {"error": "a" * 100_000 + key}))
        with pytest.raises(RuntimeError) as exc_info:
            await client.create_session(provider="google", model="flash", system_prompt="hi", api_key=key)
        assert str(exc_info.value) == "Sidecar session creation failed (HTTP 422): [error detail omitted]"

    async def test_create_session_preserves_transport_error(self, client: SidecarClient) -> None:
        key = "synthetic-secret-key"
        client._client.post = AsyncMock(side_effect=httpx.ConnectError(f"connection refused for {key}"))
        with pytest.raises(RuntimeError, match="connection refused for \\[redacted\\]"):
            await client.create_session(provider="google", model="flash", system_prompt="hi", api_key=key)

    # -- create_session with tools --
    async def test_client_create_session_with_tools(self, client: SidecarClient, tmp_path: Path) -> None:
        mock_resp = _mock_response(200, {"session_id": "sess-tools"})
        client._client.post = AsyncMock(return_value=mock_resp)

        sid = await client.create_session(
            provider="gemini",
            model="gemini-2.5-pro",
            system_prompt="Be helpful",
            cwd=str(tmp_path),
            tools=["read", "bash"],
        )
        assert sid == "sess-tools"

        call_kwargs = client._client.post.call_args
        body = call_kwargs.kwargs["json"]
        assert body["tools"] == ["read", "bash"]

    # -- create_session without tools omits key --
    async def test_client_create_session_without_tools(self, client: SidecarClient, tmp_path: Path) -> None:
        mock_resp = _mock_response(200, {"session_id": "sess-no-tools"})
        client._client.post = AsyncMock(return_value=mock_resp)

        sid = await client.create_session(
            provider="gemini",
            model="gemini-2.5-pro",
            system_prompt="Be helpful",
            cwd=str(tmp_path),
        )
        assert sid == "sess-no-tools"

        call_kwargs = client._client.post.call_args
        body = call_kwargs.kwargs["json"]
        assert "tools" not in body

    # -- prompt success --
    async def test_client_prompt_success(self, client: SidecarClient) -> None:
        mock_resp = _mock_response(
            200,
            {
                "text": "Hello!",
                "usage": {
                    "input_tokens": 10,
                    "output_tokens": 20,
                    "cache_read_tokens": 5,
                    "cache_write_tokens": 3,
                    "cost_usd": 0.001,
                    "duration_ms": 150,
                },
                "stop_reason": "end_turn",
            },
        )
        client._client.post = AsyncMock(return_value=mock_resp)

        result = await client.prompt("sess-1", "hi")
        assert result.success is True
        assert result.text == "Hello!"
        assert result.stop_reason == "end_turn"
        assert result.usage is not None
        assert result.usage.input_tokens == 10
        assert result.usage.output_tokens == 20
        assert result.usage.cache_read_tokens == 5
        assert result.usage.cache_write_tokens == 3
        assert result.usage.cost_usd == 0.001
        assert result.usage.cost_partial is False
        assert result.usage.duration_ms == 150

    async def test_client_prompt_deserializes_partial_cost(self, client: SidecarClient) -> None:
        """A lower-bound cost must survive deserialization with its partial flag."""
        mock_resp = _mock_response(
            200,
            {
                "text": "Hello!",
                "usage": {
                    "input_tokens": 10,
                    "output_tokens": 20,
                    "cost_usd": 1.25,
                    "cost_partial": True,
                },
            },
        )
        client._client.post = AsyncMock(return_value=mock_resp)

        result = await client.prompt("sess-1", "hi")
        assert result.usage is not None
        assert result.usage.cost_usd == 1.25
        assert result.usage.cost_partial is True, "callers must be able to tell a lower bound from a total"

    async def test_client_prompt_tolerates_missing_partial_flag(self, client: SidecarClient) -> None:
        """An older sidecar omits cost_partial; it must default to a complete total."""
        mock_resp = _mock_response(200, {"text": "Hello!", "usage": {"input_tokens": 1, "cost_usd": 2.0}})
        client._client.post = AsyncMock(return_value=mock_resp)

        result = await client.prompt("sess-1", "hi")
        assert result.usage is not None
        assert result.usage.cost_partial is False

    # -- prompt failure --
    async def test_client_prompt_failure(self, client: SidecarClient) -> None:
        mock_resp = _mock_response(500, {"error": "internal error"})
        client._client.post = AsyncMock(return_value=mock_resp)

        result = await client.prompt("sess-1", "hi")
        assert result.success is False
        assert result.text == "internal error"
        assert result.error == "internal error"

    # -- prompt with error field on 200 --
    async def test_client_prompt_with_error_field(self, client: SidecarClient) -> None:
        """Prompt returns success=False when sidecar response contains error field."""
        mock_resp = _mock_response(
            200,
            {
                "text": "partial output",
                "usage": {"input_tokens": 10, "output_tokens": 5},
                "error": "AI model returned an error during processing",
            },
        )
        client._client.post = AsyncMock(return_value=mock_resp)

        result = await client.prompt("sess-1", "hi")
        assert result.success is False
        assert result.text == "partial output"
        assert result.error == "AI model returned an error during processing"
        assert result.usage is not None
        assert result.usage.input_tokens == 10

    async def test_client_prompt_error_stop_is_distinguishable(self, client: SidecarClient) -> None:
        """Partial text + error must not look like a clean end_turn."""
        mock_resp = _mock_response(
            200,
            {
                "text": "partial output",
                "usage": {"input_tokens": 10, "output_tokens": 5},
                "error": "provider exploded",
                "stop_reason": "error",
            },
        )
        client._client.post = AsyncMock(return_value=mock_resp)

        result = await client.prompt("sess-1", "hi")
        assert result.success is False
        assert result.stop_reason == "error"
        assert result.stop_reason != "end_turn"

    async def test_client_prompt_tolerates_missing_stop_reason(self, client: SidecarClient) -> None:
        """An older sidecar omits stop_reason; callers get None, not an error."""
        client._client.post = AsyncMock(return_value=_mock_response(200, {"text": "hi"}))
        result = await client.prompt("sess-1", "hi")
        assert result.success is True
        assert result.stop_reason is None

    async def test_client_prompt_error_only_uses_error_as_text(self, client: SidecarClient) -> None:
        client._client.post = AsyncMock(return_value=_mock_response(200, {"error": "provider unavailable", "text": ""}))
        result = await client.prompt("sess-1", "hi")
        assert result.success is False
        assert result.text == result.error == "provider unavailable"

    # -- prompt empty text --
    async def test_client_prompt_empty_text(self, client: SidecarClient) -> None:
        """Prompt returns success=True with empty text (valid for tool-only responses)."""
        mock_resp = _mock_response(
            200,
            {
                "text": "",
                "usage": {"input_tokens": 10, "output_tokens": 0},
            },
        )
        client._client.post = AsyncMock(return_value=mock_resp)

        result = await client.prompt("sess-1", "run the tool")
        assert result.success is True
        assert result.text == ""
        assert result.usage is not None

    # -- prompt request_id (#1397) --
    @pytest.mark.parametrize("kwargs", [{}, {"request_id": None}], ids=["omitted", "none"])
    async def test_client_prompt_omits_request_id_when_unset(
        self, client: SidecarClient, kwargs: dict[str, Any]
    ) -> None:
        """Backward compatibility: omit request_id from JSON payload when omitted or None."""
        client._client.post = AsyncMock(return_value=_mock_response(200, {"text": "Hello!"}))

        result = await client.prompt("sess-1", "hi", **kwargs)

        assert result.success is True
        body = client._client.post.call_args.kwargs["json"]
        assert body == {"message": "hi"}
        assert "request_id" not in body

    async def test_client_prompt_includes_request_id(self, client: SidecarClient) -> None:
        """Supplying request_id includes it in the posted JSON payload."""
        client._client.post = AsyncMock(return_value=_mock_response(200, {"text": "Hello!"}))

        result = await client.prompt("sess-1", "hi", request_id="req-123")

        assert result.success is True
        body = client._client.post.call_args.kwargs["json"]
        assert body == {"message": "hi", "request_id": "req-123"}

    async def test_client_prompt_forwards_empty_request_id(self, client: SidecarClient) -> None:
        """Empty request_id is forwarded unchanged so the server's HTTP 400 surfaces on AIResult."""
        error_msg = "request_id must be a non-empty string"
        client._client.post = AsyncMock(return_value=_mock_response(400, {"error": error_msg}))

        result = await client.prompt("sess-1", "hi", request_id="")

        body = client._client.post.call_args.kwargs["json"]
        assert body == {"message": "hi", "request_id": ""}
        assert result.success is False
        assert result.status_code == 400
        assert result.error == error_msg
        assert result.text == error_msg

    async def test_client_prompt_surfaces_request_id_conflict_409(self, client: SidecarClient) -> None:
        """Reusing a request_id with a different message surfaces HTTP 409 on AIResult."""
        error_msg = "request_id 'req-123' was already used with a different message"
        client._client.post = AsyncMock(return_value=_mock_response(409, {"error": error_msg}))

        result = await client.prompt("sess-1", "different message", request_id="req-123")

        body = client._client.post.call_args.kwargs["json"]
        assert body == {"message": "different message", "request_id": "req-123"}
        assert result.success is False
        assert result.status_code == 409
        assert result.error == error_msg
        assert result.text == error_msg

    async def test_client_prompt_replayed_false_on_normal_response(self, client: SidecarClient) -> None:
        """Normal non-replayed 200 responses set AIResult.replayed to False."""
        client._client.post = AsyncMock(return_value=_mock_response(200, {"text": "Hello!"}))

        result = await client.prompt("sess-1", "hi", request_id="req-1")

        assert result.success is True
        assert result.text == "Hello!"
        assert result.replayed is False

    @pytest.mark.parametrize(
        ("payload", "headers"),
        [
            ({"text": "cached", "replayed": True}, None),
            ({"text": "cached"}, {"X-Request-Id-Replayed": "true"}),
        ],
        ids=["json_flag", "header"],
    )
    async def test_client_prompt_sets_replayed_on_replay_response(
        self,
        client: SidecarClient,
        payload: dict[str, Any],
        headers: dict[str, str] | None,
    ) -> None:
        """prompt() sets AIResult.replayed=True from either JSON flag or X-Request-Id-Replayed header."""
        client._client.post = AsyncMock(return_value=_mock_response(200, payload, headers=headers))

        result = await client.prompt("sess-1", "hi", request_id="req-1")

        assert result.success is True
        assert result.text == "cached"
        assert result.replayed is True

    # -- delete_session --
    async def test_client_delete_session(self, client: SidecarClient) -> None:
        mock_resp = _mock_response(200)
        client._client.delete = AsyncMock(return_value=mock_resp)

        await client.delete_session("sess-1")
        client._client.delete.assert_awaited_once_with("/sessions/sess-1")

    # -- abort --
    async def test_client_abort(self, client: SidecarClient) -> None:
        mock_resp = _mock_response(200)
        client._client.post = AsyncMock(return_value=mock_resp)

        await client.abort("sess-1")
        client._client.post.assert_awaited_once_with("/sessions/sess-1/abort")


# ---------------------------------------------------------------------------
# 4. Convenience functions (mock client)
# ---------------------------------------------------------------------------


class TestConvenienceFunctions:
    @pytest.fixture()
    def mock_client(self) -> Iterator[AsyncMock]:
        """Patch get_sidecar_client to return a fully-mocked SidecarClient."""
        client = AsyncMock(spec=SidecarClient)
        with patch("pi_sidecar_client.get_sidecar_client", return_value=client):
            yield client

    # -- call_ai creates session --
    async def test_call_ai_creates_session(self, mock_client: AsyncMock) -> None:
        mock_client.create_session.return_value = "sess-new"
        mock_client.prompt.return_value = AIResult(success=True, text="ok")

        result = await call_ai("hello", ai_provider="gemini", ai_model="gemini-2.5-pro")

        mock_client.create_session.assert_awaited_once()
        mock_client.prompt.assert_awaited_once_with("sess-new", "hello", timeout=None)
        assert result.success is True
        assert result.session_id == "sess-new"

    @pytest.mark.parametrize("api_key", [None, "synthetic-session-key"])
    async def test_call_ai_forwards_key_only_at_creation(self, mock_client: AsyncMock, api_key: str | None) -> None:
        mock_client.create_session.return_value = "sess-key"
        mock_client.prompt.return_value = AIResult(success=True, text="ok")

        result = await call_ai("hello", ai_provider="gemini", api_key=api_key)

        assert result.session_id == "sess-key"
        assert mock_client.create_session.call_args.kwargs["api_key"] == api_key
        assert mock_client.prompt.call_args.kwargs == {"timeout": None}

    @pytest.mark.parametrize("api_key", ["synthetic-session-key", ""])
    async def test_call_ai_reuse_rejects_key_without_prompt(self, mock_client: AsyncMock, api_key: str) -> None:
        with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
            result = await call_ai("hello", session_id="existing", api_key=api_key)

        assert result.success is False
        assert result.error is not None and "api_key" in result.error
        assert result.text == result.error
        assert result.session_id == ("existing" if api_key else None)
        mock_client.create_session.assert_not_awaited()
        mock_client.prompt.assert_not_awaited()
        mock_client.delete_session.assert_not_awaited()
        if api_key:
            assert api_key not in result.error
            assert api_key not in str(log_debug.call_args_list)

    # -- call_ai passes tools --
    async def test_call_ai_passes_tools(self, mock_client: AsyncMock) -> None:
        mock_client.create_session.return_value = "sess-tools"
        mock_client.prompt.return_value = AIResult(success=True, text="ok")

        result = await call_ai(
            "hello",
            ai_provider="gemini",
            ai_model="gemini-2.5-pro",
            tools=["read", "grep"],
        )

        call_kwargs = mock_client.create_session.call_args
        assert call_kwargs.kwargs["tools"] == ["read", "grep"]
        assert result.success is True

    # -- call_ai without tools passes None --
    async def test_call_ai_without_tools(self, mock_client: AsyncMock) -> None:
        mock_client.create_session.return_value = "sess-no-tools"
        mock_client.prompt.return_value = AIResult(success=True, text="ok")

        await call_ai("hello", ai_provider="gemini", ai_model="gemini-2.5-pro")

        call_kwargs = mock_client.create_session.call_args
        assert call_kwargs.kwargs["tools"] is None

    # -- call_ai reuses session --
    async def test_call_ai_reuses_session(self, mock_client: AsyncMock) -> None:
        mock_client.prompt.return_value = AIResult(success=True, text="ok")

        result = await call_ai("hello", session_id="existing-sess")

        mock_client.create_session.assert_not_awaited()
        mock_client.prompt.assert_awaited_once_with("existing-sess", "hello", timeout=None)
        assert result.session_id == "existing-sess"

    # -- call_ai cleans up on error --
    async def test_call_ai_cleans_up_on_error(self, mock_client: AsyncMock) -> None:
        mock_client.create_session.return_value = "sess-fail"
        mock_client.prompt.side_effect = RuntimeError("boom")

        result = await call_ai("hello", ai_provider="claude", ai_model="sonnet")

        assert result.success is False
        assert result.text == "boom"
        assert result.error == "boom"
        mock_client.delete_session.assert_awaited_once_with("sess-fail")

    # -- call_ai_once deletes session --
    async def test_call_ai_once_deletes_session(self, mock_client: AsyncMock) -> None:
        mock_client.create_session.return_value = "sess-once"
        mock_client.prompt.return_value = AIResult(success=True, text="done")

        result = await call_ai_once("hello", ai_provider="cursor", ai_model="gpt-4o")

        assert result.success is True
        assert result.session_id is None  # cleared after cleanup
        mock_client.delete_session.assert_awaited_once_with("sess-once")

    @pytest.mark.parametrize("api_key", [None, "synthetic-session-key"])
    async def test_call_ai_once_forwards_key_at_creation(self, mock_client: AsyncMock, api_key: str | None) -> None:
        mock_client.create_session.return_value = "sess-once-key"
        mock_client.prompt.return_value = AIResult(success=True, text="done")

        result = await call_ai_once("hello", api_key=api_key)

        assert result.session_id is None
        assert mock_client.create_session.call_args.kwargs["api_key"] == api_key
        mock_client.delete_session.assert_awaited_once_with("sess-once-key")

    async def test_call_ai_once_deletes_session_after_prompt_error(self, mock_client: AsyncMock) -> None:
        mock_client.create_session.return_value = "sess-failed"
        mock_client.prompt.side_effect = RuntimeError("provider unavailable")

        key = "synthetic-session-key"  # pragma: allowlist secret — test sentinel
        result = await call_ai_once("hello", api_key=key)

        assert result.success is False
        assert result.session_id is None
        mock_client.delete_session.assert_awaited_once_with("sess-failed")

    async def test_call_ai_once_preserves_session_when_cleanup_fails(self, mock_client: AsyncMock) -> None:
        mock_client.create_session.return_value = "sess-failed"
        mock_client.prompt.side_effect = RuntimeError("provider unavailable")
        mock_client.delete_session.side_effect = RuntimeError("cleanup failed")

        key = "synthetic-session-key"  # pragma: allowlist secret — test sentinel
        result = await call_ai_once("hello", api_key=key)

        assert result.success is False
        assert result.session_id == "sess-failed"
        mock_client.delete_session.assert_awaited()

    async def test_call_ai_redacts_escaped_key_in_prompt_error(self, mock_client: AsyncMock) -> None:
        key = 'synthetic-"secret-key'
        escaped_key = json.dumps(key)[1:-1]
        mock_client.create_session.return_value = "sess-key-error"
        mock_client.prompt.return_value = AIResult(success=False, text=escaped_key, error=escaped_key)

        with patch.object(pi_sidecar_client.logger, "error") as log_error:
            result = await call_ai("hello", api_key=key)

        assert key not in (result.text, result.error)
        assert escaped_key not in (result.text, result.error)
        assert key not in str(log_error.call_args_list)
        assert escaped_key not in str(log_error.call_args_list)

    async def test_call_ai_exception_preserves_sanitized_result(self, mock_client: AsyncMock) -> None:
        key = "synthetic-secret-key"
        mock_client.create_session.return_value = "sess-key-error"
        mock_client.prompt.side_effect = RuntimeError(f"provider rejected {key}")

        result = await call_ai("hello", api_key=key)

        assert not result.success
        assert result.text == result.error == "provider rejected [redacted]"
        mock_client.delete_session.assert_awaited_once_with("sess-key-error")

    async def test_call_ai_exception_hides_key_from_logs(self, mock_client: AsyncMock) -> None:
        key = "synthetic-secret-key"
        mock_client.create_session.return_value = "sess-key-error"
        mock_client.prompt.side_effect = RuntimeError(f"provider rejected {key}")

        with patch.object(pi_sidecar_client.logger, "error") as log_error:
            await call_ai("hello", api_key=key)

        assert key not in str(log_error.call_args_list)
        assert "provider rejected [redacted]" in str(log_error.call_args_list)

    async def test_call_ai_preserves_http_status_in_result(self, mock_client: AsyncMock) -> None:
        mock_client.create_session.side_effect = RuntimeError("Sidecar session creation failed (HTTP 400): invalid key")
        key = "synthetic-secret-key"  # pragma: allowlist secret — test sentinel
        result = await call_ai("hello", api_key=key)
        assert result.text == result.error == "Sidecar session creation failed (HTTP 400): invalid key"

    async def test_call_ai_rejects_unpaired_surrogate_before_http(self, mock_client: AsyncMock) -> None:
        key = "a\ud800b"
        with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
            with patch.object(pi_sidecar_client.logger, "error") as log_error:
                result = await call_ai("hello", api_key=key)

        assert result.success is False
        assert result.text == result.error == "Invalid api_key: unpaired Unicode surrogate"
        mock_client.create_session.assert_not_awaited()
        mock_client.prompt.assert_not_awaited()
        mock_client.delete_session.assert_not_awaited()
        log_debug.assert_called_once_with("API key validation: outcome=%s", "malformed")
        assert key not in str(log_debug.call_args_list)
        assert key not in str(log_error.call_args_list)

    @pytest.mark.parametrize("key", ["", "   ", "\ufeff\u00a0"], ids=["empty", "spaces", "unicode-whitespace"])
    async def test_create_session_rejects_blank_key_without_http(self, key: str) -> None:
        async with SidecarClient(base_url="http://localhost:9100") as client:
            with patch.object(client._client, "post", new_callable=AsyncMock) as post:
                with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
                    with pytest.raises(ValueError, match="^Invalid api_key: blank$") as exc_info:
                        await client.create_session(provider="google", model=key, system_prompt="hi", api_key=key)
                post.assert_not_awaited()
        log_debug.assert_called_once_with("API key validation: outcome=%s", "blank")
        if key:
            assert key not in str(exc_info.value)
            assert key not in str(log_debug.call_args_list)

    @pytest.mark.parametrize("length", [513, 1024])
    async def test_create_session_rejects_astral_oversized_key_without_http(self, length: int) -> None:
        key = "😀" * length
        async with SidecarClient(base_url="http://localhost:9100") as client:
            with patch.object(client._client, "post", new_callable=AsyncMock) as post:
                with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
                    with pytest.raises(ValueError, match="^Invalid api_key: exceeds 1024 characters$") as exc_info:
                        await client.create_session(provider="google", model=key, system_prompt="hi", api_key=key)
                post.assert_not_awaited()
        log_debug.assert_called_once_with("API key validation: outcome=%s", "oversized")
        assert key not in str(exc_info.value)
        assert key not in str(log_debug.call_args_list)

    @pytest.mark.parametrize("key", ["", "   ", "\ufeff\u00a0"], ids=["empty", "spaces", "unicode-whitespace"])
    async def test_call_ai_rejects_blank_key_without_network(self, mock_client: AsyncMock, key: str) -> None:
        with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
            result = await call_ai("hello", ai_model=key, api_key=key)
        assert result.success is False
        assert result.text == result.error == "Invalid api_key: blank"
        assert result.session_id is None
        mock_client.create_session.assert_not_awaited()
        mock_client.prompt.assert_not_awaited()
        mock_client.delete_session.assert_not_awaited()
        log_debug.assert_called_once_with("API key validation: outcome=%s", "blank")
        if key:
            assert key not in str(log_debug.call_args_list)

    @pytest.mark.parametrize("length", [513, 1024])
    async def test_call_ai_rejects_astral_oversized_key_without_network(
        self, mock_client: AsyncMock, length: int
    ) -> None:
        key = "😀" * length
        with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
            result = await call_ai("hello", ai_model=key, api_key=key)
        assert result.success is False
        assert result.text == result.error == "Invalid api_key: exceeds 1024 characters"
        assert result.session_id is None
        mock_client.create_session.assert_not_awaited()
        mock_client.prompt.assert_not_awaited()
        mock_client.delete_session.assert_not_awaited()
        log_debug.assert_called_once_with("API key validation: outcome=%s", "oversized")
        assert key not in str(log_debug.call_args_list)

    @pytest.mark.parametrize("key", ["", "   ", "\ufeff\u00a0"], ids=["empty", "spaces", "unicode-whitespace"])
    async def test_call_ai_once_rejects_blank_key_without_network(self, mock_client: AsyncMock, key: str) -> None:
        with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
            result = await call_ai_once("hello", ai_model=key, api_key=key)
        assert result.success is False
        assert result.text == result.error == "Invalid api_key: blank"
        assert result.session_id is None
        mock_client.create_session.assert_not_awaited()
        mock_client.prompt.assert_not_awaited()
        mock_client.delete_session.assert_not_awaited()
        log_debug.assert_called_once_with("API key validation: outcome=%s", "blank")
        if key:
            assert key not in str(log_debug.call_args_list)

    @pytest.mark.parametrize("length", [513, 1024])
    async def test_call_ai_once_rejects_astral_oversized_key_without_network(
        self, mock_client: AsyncMock, length: int
    ) -> None:
        key = "😀" * length
        with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
            result = await call_ai_once("hello", ai_model=key, api_key=key)
        assert result.success is False
        assert result.text == result.error == "Invalid api_key: exceeds 1024 characters"
        assert result.session_id is None
        mock_client.create_session.assert_not_awaited()
        mock_client.prompt.assert_not_awaited()
        mock_client.delete_session.assert_not_awaited()
        log_debug.assert_called_once_with("API key validation: outcome=%s", "oversized")
        assert key not in str(log_debug.call_args_list)

    async def test_call_ai_once_rejects_unpaired_surrogate_with_safe_log(self, mock_client: AsyncMock) -> None:
        key = "a\ud800b"
        with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
            result = await call_ai_once("hello", api_key=key)
        assert result.success is False
        assert result.text == result.error == "Invalid api_key: unpaired Unicode surrogate"
        assert result.session_id is None
        log_debug.assert_called_once_with("API key validation: outcome=%s", "malformed")
        assert key not in str(log_debug.call_args_list)
        mock_client.create_session.assert_not_awaited()
        mock_client.prompt.assert_not_awaited()
        mock_client.delete_session.assert_not_awaited()

    async def test_call_ai_rejects_oversized_key_with_safe_log(self, mock_client: AsyncMock) -> None:
        key = "x" * 1025
        with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
            result = await call_ai("hello", ai_model=key, api_key=key)
        assert result.error == "Invalid api_key: exceeds 1024 characters"
        mock_client.create_session.assert_not_awaited()
        log_debug.assert_called_once_with("API key validation: outcome=%s", "oversized")
        assert key not in str(log_debug.call_args_list)

    async def test_call_ai_once_rejects_oversized_key_with_safe_log(self, mock_client: AsyncMock) -> None:
        key = "x" * 1025
        with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
            result = await call_ai_once("hello", ai_model=key, api_key=key)
        assert result.error == "Invalid api_key: exceeds 1024 characters"
        mock_client.create_session.assert_not_awaited()
        log_debug.assert_called_once_with("API key validation: outcome=%s", "oversized")
        assert key not in str(log_debug.call_args_list)

    async def test_call_ai_once_redacts_keyed_debug_fields(self, mock_client: AsyncMock) -> None:
        key = "synthetic-secret-key"
        mock_client.create_session.return_value = "sess-once"
        mock_client.prompt.return_value = AIResult(success=True, text="ok")
        with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
            await call_ai_once(
                "hello",
                ai_provider=f"provider-{key}",
                ai_model=f"model-{key}",
                agent_dir=f"/tmp/{key}",
                tools=[key],
                api_key=key,
            )
        assert key not in str(log_debug.call_args_list)
        assert "[redacted]" in str(log_debug.call_args_list)

    async def test_call_ai_redacts_mixed_prompt_error(self, mock_client: AsyncMock) -> None:
        key = 'a"é'
        mock_client.create_session.return_value = "sess-key-error"
        mock_client.prompt.return_value = AIResult(success=False, text='rejected a\\"é', error='rejected a\\"é')
        result = await call_ai("hello", api_key=key)
        assert result.text == result.error == "rejected [redacted]"

    async def test_call_ai_redacts_encoded_prompt_error(self, mock_client: AsyncMock) -> None:
        key = "séc-ret"
        secret = json.dumps(key, ensure_ascii=True)[1:-1].replace("00e9", "00E9")
        mock_client.create_session.return_value = "sess-key-error"
        mock_client.prompt.return_value = AIResult(success=False, text=f"rejected {secret}", error=f"rejected {secret}")
        result = await call_ai("hello", api_key=key)
        assert result.text == result.error == "rejected [redacted]"

    # -- call_ai_once passes tools --
    async def test_call_ai_once_passes_tools(self, mock_client: AsyncMock) -> None:
        mock_client.create_session.return_value = "sess-once-tools"
        mock_client.prompt.return_value = AIResult(success=True, text="done")

        result = await call_ai_once(
            "hello",
            ai_provider="gemini",
            ai_model="gemini-2.5-pro",
            tools=["bash"],
        )

        assert result.success is True
        call_kwargs = mock_client.create_session.call_args
        assert call_kwargs.kwargs["tools"] == ["bash"]

    # -- call_ai surfaces sidecar error --
    async def test_call_ai_surfaces_sidecar_error(self, mock_client: AsyncMock) -> None:
        """call_ai surfaces error field from sidecar prompt response."""
        mock_client.create_session.return_value = "sess-err"
        mock_client.prompt.return_value = AIResult(success=False, text="partial output", error="AI error: rate limited")

        result = await call_ai("hello", ai_provider="gemini", ai_model="gemini-2.5-pro")

        assert result.success is False
        assert result.text == "partial output"
        assert result.error == "AI error: rate limited"
        assert result.session_id == "sess-err"

    # -- list_models no filter --
    async def test_list_models_no_filter(self, mock_client: AsyncMock) -> None:
        models = [
            {"id": "m1", "provider": "google"},
            {"id": "m2", "provider": "google-vertex-claude"},
        ]
        mock_client.get_models.return_value = models

        result = await list_models()
        assert result == models

    # -- list_models with filter --
    async def test_list_models_with_filter(self, mock_client: AsyncMock) -> None:
        models = [
            {"id": "m1", "provider": "google"},
            {"id": "m2", "provider": "google-vertex-claude"},
            {"id": "m3", "provider": "google"},
        ]
        mock_client.get_models.return_value = models

        # "gemini" maps to "google"
        result = await list_models(provider="gemini")
        assert len(result) == 2
        assert all(m["provider"] == "google" for m in result)

        # "claude" maps to "google-vertex-claude"
        result = await list_models(provider="claude")
        assert len(result) == 1
        assert result[0]["provider"] == "google-vertex-claude"


# ---------------------------------------------------------------------------
# 5. Singleton
# ---------------------------------------------------------------------------


class TestSingleton:
    def test_get_sidecar_client_singleton(self) -> None:
        c1 = get_sidecar_client()
        c2 = get_sidecar_client()
        assert c1 is c2

    def test_sidecar_url_env_backed_at_access_and_construction(self) -> None:
        """SIDECAR_URL, SidecarClient(), and get_sidecar_client() read env."""
        prev = os.environ.get("SIDECAR_URL")
        prev_client = pi_sidecar_client._client
        try:
            os.environ["SIDECAR_URL"] = "http://127.0.0.1:19100"
            assert pi_sidecar_client.SIDECAR_URL == "http://127.0.0.1:19100"
            assert pi_sidecar_client.SIDECAR_URL == "http://127.0.0.1:19100"
            assert SidecarClient()._base_url == "http://127.0.0.1:19100"

            pi_sidecar_client._client = None
            singleton = get_sidecar_client()
            assert singleton._base_url == "http://127.0.0.1:19100"

            os.environ["SIDECAR_URL"] = "http://127.0.0.1:19200"
            assert pi_sidecar_client.SIDECAR_URL == "http://127.0.0.1:19200"
            assert SidecarClient()._base_url == "http://127.0.0.1:19200"
        finally:
            if prev is None:
                os.environ.pop("SIDECAR_URL", None)
            else:
                os.environ["SIDECAR_URL"] = prev
            pi_sidecar_client._client = prev_client

    def test_sidecar_url_assignment_sets_env_and_client_base_url(self) -> None:
        """Assigning pi_sidecar_client.SIDECAR_URL updates os.environ and new clients."""
        prev = os.environ.get("SIDECAR_URL")
        try:
            os.environ.pop("SIDECAR_URL", None)
            pi_sidecar_client.SIDECAR_URL = "http://127.0.0.1:19300/"
            assert os.environ["SIDECAR_URL"] == "http://127.0.0.1:19300"
            assert pi_sidecar_client.SIDECAR_URL == "http://127.0.0.1:19300"
            assert SidecarClient()._base_url == "http://127.0.0.1:19300"
            assert "SIDECAR_URL" in dir(pi_sidecar_client)
        finally:
            if prev is None:
                os.environ.pop("SIDECAR_URL", None)
            else:
                os.environ["SIDECAR_URL"] = prev


# ---------------------------------------------------------------------------
# 6. Utility functions
# ---------------------------------------------------------------------------


class TestUtilityFunctions:
    @pytest.mark.parametrize(
        ("key", "secret"),
        [
            ('a"é', 'a\\"é'),
            ('a"é', 'a\\"\\u00E9'),
            ('a"é', "a%22%C3%A9"),
            ("Ab", "%41b"),
            ('a"é', '%61"é'),
            ('a"é', "a%22\\u00e9"),
            ('a"é', 'a\\"%c3%a9'),
            ('a"é', 'a"é'),
            ("Ab", "Ab"),
            ("\\" * 64 + "X", "\\" * 64 + "Y"),
            ("é", "\\u00E9"),
            ("😀", "\\uD83D\\uDE00"),
            ("é", "\\uD800"),
        ],
    )
    def test_redact_key_variants(self, key: str, secret: str) -> None:
        expected = secret if key == "\\" * 64 + "X" or secret == "\\uD800" else "[redacted]"
        assert _redact_api_key(secret, key) == expected

    def test_redact_repeated_backslash_near_match(self) -> None:
        key = "\\" * 128 + "X"
        value = ("\\" * 128 + "Y") * 100
        assert _redact_api_key(value, key) == "[error detail omitted]"

    def test_redact_max_key_near_match(self) -> None:
        key = "a" * 1023 + "X"
        value = "a" * 1023 + "Y"
        assert _redact_api_key(value, key) == value
        assert _redact_api_key(key, key) == "[redacted]"

    def test_redact_long_near_match_within_time_bound(self) -> None:
        key = "a" * 1023 + "X"
        value = "a" * 2048
        start = perf_counter()
        for _ in range(5):
            assert _redact_api_key(value, key) == value
        assert perf_counter() - start < 2.0

    def test_redact_mixed_escapes_at_maximum_key_length(self) -> None:
        key = "a" * 1021 + '"é😀'
        secret = "a" * 1021 + "%22\\u00e9%f0%9f%98%80"
        assert _redact_api_key("prefix " + secret, key) == "prefix [redacted]"

    def test_redact_oversized_detail_without_partial_secret(self) -> None:
        key = "secret-key"
        assert _redact_api_key("a" * 2048 + key, key) == "[error detail omitted]"

    def test_redact_preserves_literal_case(self) -> None:
        assert _redact_api_key("ab AB %61b", "Ab") == "ab AB %61b"

    async def test_check_sidecar_available_ok(self) -> None:
        """Health returns ok → (True, 'Sidecar is ready')."""
        with patch.object(SidecarClient, "health", new_callable=AsyncMock) as mock_health:
            mock_health.return_value = {"status": "ok", "sessions": 0}
            available, msg = await check_sidecar_available()
            assert available is True
            assert msg == "Sidecar is ready"

    async def test_check_sidecar_available_not_ready(self) -> None:
        """Health raises HTTPStatusError 503 → (False, ...)."""
        response = httpx.Response(
            status_code=503,
            json={"status": "starting", "message": "Model discovery in progress"},
            request=httpx.Request("GET", "http://test/health"),
        )
        with patch.object(SidecarClient, "health", new_callable=AsyncMock) as mock_health:
            mock_health.side_effect = httpx.HTTPStatusError(
                "Service Unavailable", request=response.request, response=response
            )
            available, msg = await check_sidecar_available()
            assert available is False
            assert "starting" in msg.lower()

    async def test_check_sidecar_available_503_non_json_body(self) -> None:
        """503 with non-JSON body falls through to unhealthy message."""
        response = httpx.Response(
            status_code=503,
            content=b"Service Temporarily Unavailable",
            request=httpx.Request("GET", "http://test/health"),
        )
        with patch.object(SidecarClient, "health", new_callable=AsyncMock) as mock_health:
            mock_health.side_effect = httpx.HTTPStatusError(
                "Service Unavailable", request=response.request, response=response
            )
            available, msg = await check_sidecar_available()
            assert available is False
            assert msg == "Sidecar unhealthy (HTTP 503)"

    async def test_check_sidecar_available_unreachable(self) -> None:
        """Health raises ConnectError → (False, 'Sidecar unavailable: ...')."""
        with patch.object(SidecarClient, "health", new_callable=AsyncMock) as mock_health:
            mock_health.side_effect = httpx.ConnectError("refused")
            available, msg = await check_sidecar_available()
            assert available is False
            assert "unavailable" in msg.lower()

    async def test_run_parallel_with_limit(self) -> None:
        """Runs tasks respecting concurrency limit."""
        results = []

        async def task(n: int) -> int:
            results.append(n)
            return n * 2

        output = await run_parallel_with_limit([task(1), task(2), task(3)], max_concurrency=2)
        assert sorted(output) == [2, 4, 6]
        assert sorted(results) == [1, 2, 3]

    async def test_run_parallel_with_limit_returns_exceptions(self) -> None:
        """Exceptions are returned, not raised."""

        async def ok() -> str:
            return "ok"

        async def fail() -> None:
            raise ValueError("boom")

        output = await run_parallel_with_limit([ok(), fail()])
        assert output[0] == "ok"
        assert isinstance(output[1], ValueError)


# ---------------------------------------------------------------------------
# 7. Record usage
# ---------------------------------------------------------------------------


class TestRecordUsage:
    async def test_record_usage_no_callback(self) -> None:
        """record_usage is a no-op when no callback registered."""
        pi_sidecar_client._usage_recorder = None
        result = AIResult(success=True, text="hello")
        # Should not raise
        await result.record_usage(request_id="j1", call_type="test")

    async def test_record_usage_with_callback(self) -> None:
        """record_usage calls the registered callback."""
        mock_recorder = AsyncMock()
        pi_sidecar_client._usage_recorder = mock_recorder
        try:
            result = AIResult(success=True, text="hello", usage=AITokenUsage(input_tokens=100))
            await result.record_usage(
                request_id="j1",
                call_type="analysis",
                prompt_chars=500,
                ai_provider="gemini",
                ai_model="gemini-2.5-flash",
            )
            mock_recorder.assert_awaited_once_with(
                request_id="j1",
                result=result,
                call_type="analysis",
                prompt_chars=500,
                ai_provider="gemini",
                ai_model="gemini-2.5-flash",
            )
        finally:
            pi_sidecar_client._usage_recorder = None

    async def test_record_usage_callback_error_suppressed(self) -> None:
        """record_usage swallows callback exceptions."""
        mock_recorder = AsyncMock(side_effect=RuntimeError("db down"))
        pi_sidecar_client._usage_recorder = mock_recorder
        try:
            result = AIResult(success=True, text="hello")
            # Should not raise
            await result.record_usage(request_id="j1", call_type="test")
        finally:
            pi_sidecar_client._usage_recorder = None

    def test_set_usage_recorder(self) -> None:
        """set_usage_recorder sets the module-level callback."""
        original = pi_sidecar_client._usage_recorder
        try:

            async def my_recorder(**kwargs: Any) -> None:
                pass

            set_usage_recorder(my_recorder)
            assert pi_sidecar_client._usage_recorder is my_recorder
        finally:
            pi_sidecar_client._usage_recorder = original


@pytest.mark.asyncio
async def test_async_context_manager() -> None:
    async with SidecarClient(base_url="http://127.0.0.1:59999") as client:
        assert isinstance(client, SidecarClient)


@pytest.mark.asyncio
async def test_async_context_manager_closes_on_exit() -> None:
    client: SidecarClient
    async with SidecarClient(base_url="http://127.0.0.1:59999") as client:
        pass
    with pytest.raises(RuntimeError, match="already closed"):
        async with client:
            pass


@pytest.mark.asyncio
async def test_async_context_manager_reuse_after_close() -> None:
    client = SidecarClient(base_url="http://127.0.0.1:59999")
    await client.close()
    with pytest.raises(RuntimeError, match="already closed"):
        async with client:
            pass


class _SseBody(httpx.AsyncByteStream):
    """Fake SSE body: fixed chunks, optionally followed by an indefinite wait."""

    def __init__(self, chunks: list[bytes], *, hang: bool, delay: float = 0.0) -> None:
        self._chunks = chunks
        self._hang = hang
        self._delay = delay
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        if self._delay:
            # A turn that was already running: its frames follow our prompt's
            # (fast) busy rejection, not the other way round.
            await asyncio.sleep(self._delay)
        for chunk in self._chunks:
            yield chunk
        if self._hang:
            await asyncio.Event().wait()  # an idle feed: only keepalives would arrive

    async def aclose(self) -> None:
        self.closed = True


class _SseTransport(httpx.AsyncBaseTransport):
    """Serves GET /sessions/:id/events from _SseBody and fakes POST /prompt."""

    def __init__(
        self,
        chunks: list[bytes],
        *,
        hang: bool,
        prompt_hangs: bool,
        prompt_status: int = 200,
        prompt_error: str | None = None,
        prompt_gate: asyncio.Event | None = None,
        frame_delay: float = 0.0,
        prompt_replayed: bool | None = None,
        prompt_replayed_header: bool = False,
        prompt_text: str = "hi",
    ) -> None:
        self.stream = _SseBody(chunks, hang=hang, delay=frame_delay)
        self._prompt_hangs = prompt_hangs
        self._prompt_status = prompt_status
        self._prompt_error = prompt_error
        self._prompt_gate = prompt_gate
        self._prompt_replayed = prompt_replayed
        self._prompt_replayed_header = prompt_replayed_header
        self._prompt_text = prompt_text
        self.prompt_cancelled = False
        self.prompt_bodies: list[dict[str, Any]] = []

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=self.stream)
        self.prompt_bodies.append(json.loads(await request.aread()))
        if self._prompt_gate is not None:
            await self._prompt_gate.wait()  # the test decides when the prompt answers
        if self._prompt_status != 200:
            return httpx.Response(self._prompt_status, json={"error": "session busy: a turn is running"})
        headers = {"X-Request-Id-Replayed": "true"} if self._prompt_replayed_header else None
        if self._prompt_error is not None:
            # A turn that ran and failed: 200 with `error`, as the server answers.
            payload: dict[str, Any] = {"text": "", "error": self._prompt_error}
            if self._prompt_replayed is not None:
                payload["replayed"] = self._prompt_replayed
            return httpx.Response(200, json=payload, headers=headers)
        if not self._prompt_hangs:
            payload = {"text": self._prompt_text}
            if self._prompt_replayed is not None:
                payload["replayed"] = self._prompt_replayed
            return httpx.Response(200, json=payload, headers=headers)
        try:
            while True:
                await asyncio.Event().wait()  # the turn never answers: close must cancel it
        except asyncio.CancelledError:
            self.prompt_cancelled = True
            raise


# One well-formed turn worth of frames, with the cases SSE parsers get wrong: a
# frame AND a utf-8 character split across chunks, a keepalive comment, two data
# lines in one event, a malformed payload, and a CRLF terminator. `h\xc3` +
# `\xa9` is "é".
STREAM_FRAMES = [
    b'data: {"type":"session","sessionId":"s1"}\n\n',
    b'data: {"type":"text_delta","turnId":1,"delta":"h\xc3',
    b'\xa9"}\n\n',
    b": keepalive\n\n",
    b'data: {"type":"turn_start",\ndata: "turnId":1}\n\n',
    b"data: not json at all\n\n",
    b'data: {"type":"turn_end","turnId":1,"text":"hi","aborted":false}\r\n\r\n',
]


def _stream_client(transport: _SseTransport) -> SidecarClient:
    """A SidecarClient whose transport is the fake SSE server."""
    client = SidecarClient(base_url="http://test")
    # The constructor builds its own client; swap in the fake transport.
    client._client = httpx.AsyncClient(base_url="http://test", transport=transport)
    return client


async def _closed_mid_turn() -> _SseTransport:
    """Advance to the first frame of a live turn, then close the stream."""
    transport = _SseTransport(STREAM_FRAMES[:2], hang=True, prompt_hangs=True)
    stream = _stream_client(transport).stream_prompt("s1", "hello")
    assert (await anext(stream))["type"] == "session"
    await stream.aclose()
    return transport


@pytest.mark.asyncio
async def test_stream_prompt_parses_sse_frames() -> None:
    """Split chunks, keepalives, multi-line data, a malformed frame and CRLF."""
    transport = _SseTransport(STREAM_FRAMES, hang=False, prompt_hangs=False)
    events = [event async for event in _stream_client(transport).stream_prompt("s1", "hello")]
    assert [event["type"] for event in events] == ["session", "text_delta", "turn_start", "turn_end"]
    assert events[1]["delta"] == "hé"
    assert events[3]["text"] == "hi"


@pytest.mark.asyncio
async def test_stream_prompt_close_closes_feed() -> None:
    """Closing mid-turn closes the SSE response, so the server detaches us."""
    assert (await _closed_mid_turn()).stream.closed


@pytest.mark.asyncio
async def test_stream_prompt_close_cancels_pending_prompt() -> None:
    """Closing mid-turn cancels the in-flight prompt request."""
    assert (await _closed_mid_turn()).prompt_cancelled


@pytest.mark.asyncio
async def test_stream_prompt_yields_error_frame_of_failed_turn() -> None:
    """A turn that failed still reports itself through its terminal `error` frame."""
    transport = _SseTransport(
        [STREAM_FRAMES[0], b'data: {"type":"error","turnId":1,"message":"boom"}\n\n'],
        hang=False,
        prompt_hangs=False,
        prompt_error="boom",
    )
    events = [event async for event in _stream_client(transport).stream_prompt("s1", "hello")]
    assert [event["type"] for event in events] == ["session", "error"]
    assert events[1]["message"] == "boom"


@pytest.mark.asyncio
async def test_stream_prompt_raises_when_failed_prompt_has_no_terminal_frame() -> None:
    """No terminal frame means nothing to report: raise, with the prompt's error."""
    transport = _SseTransport(STREAM_FRAMES[:1], hang=False, prompt_hangs=False, prompt_error="boom")
    with pytest.raises(RuntimeError, match="ended before turn_end/error: boom"):
        [event async for event in _stream_client(transport).stream_prompt("s1", "hello")]


@pytest.mark.asyncio
async def test_stream_prompt_stops_at_error_frame() -> None:
    """An `error` frame is terminal: nothing after it is yielded."""
    transport = _SseTransport(
        [STREAM_FRAMES[0], b'data: {"type":"error","turnId":1,"message":"boom"}\n\n', STREAM_FRAMES[3]],
        hang=False,
        prompt_hangs=False,
    )
    events = [event async for event in _stream_client(transport).stream_prompt("s1", "hello")]
    assert [event["type"] for event in events] == ["session", "error"]


@pytest.mark.asyncio
async def test_stream_prompt_raises_when_feed_ends_without_terminal() -> None:
    """A feed that closes with no terminal frame must raise, not report success."""
    transport = _SseTransport(STREAM_FRAMES[:1], hang=False, prompt_hangs=False)
    with pytest.raises(RuntimeError, match="ended before turn_end/error"):
        [event async for event in _stream_client(transport).stream_prompt("s1", "hello")]


@pytest.mark.asyncio
async def test_stream_prompt_raises_when_prompt_rejected() -> None:
    """A rejected prompt is authoritative: another client's turn is never yielded."""
    transport = _SseTransport(STREAM_FRAMES, hang=False, prompt_hangs=False, prompt_status=409, frame_delay=0.05)
    yielded: list[dict] = []
    with pytest.raises(RuntimeError, match="busy"):
        async for event in _stream_client(transport).stream_prompt("s1", "hello"):
            yielded.append(event)
    assert yielded == []
    assert transport.stream.closed  # the foreign turn's feed was dropped


@pytest.mark.asyncio
async def test_stream_prompt_raises_when_foreign_turn_ends_before_prompt_verdict() -> None:
    """Their turn_end is not returned as our result when our prompt was rejected."""
    gate = asyncio.Event()
    transport = _SseTransport(STREAM_FRAMES, hang=False, prompt_hangs=False, prompt_status=409, prompt_gate=gate)
    stream = _stream_client(transport).stream_prompt("s1", "hello")
    assert (await anext(stream))["type"] == "session"
    assert (await anext(stream))["type"] == "text_delta"
    assert (await anext(stream))["type"] == "turn_start"
    pending = asyncio.ensure_future(anext(stream))  # their turn_end
    await asyncio.sleep(0.05)
    assert not pending.done()  # blocked on the prompt verdict, not returning their turn
    gate.set()
    with pytest.raises(RuntimeError, match="busy"):
        await pending
    assert transport.stream.closed


@pytest.mark.asyncio
async def test_iter_sse_events_parses_large_single_chunk_linearly() -> None:
    """Large multi-line chunks are split once in linear time (#1165)."""
    count = 5000
    big_chunk = (
        "".join(f'data: {{"type":"text_delta","turnId":1,"delta":"c{i}"}}\n\n' for i in range(count)).encode("utf-8")
        + b'data: {"type":"turn_end","turnId":1,"text":"done","aborted":false}\n\n'
    )
    transport = _SseTransport([big_chunk], hang=False, prompt_hangs=False)
    events = [event async for event in _stream_client(transport).stream_prompt("s1", "hello")]
    assert len(events) == count + 1
    assert events[0]["delta"] == "c0"
    assert events[-2]["delta"] == f"c{count - 1}"
    assert events[-1]["type"] == "turn_end"


@pytest.mark.asyncio
async def test_stream_prompt_avoids_asyncio_wait_per_frame_after_prompt_accepted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Once prompt_task finishes, stream_prompt iterates frames without per-frame asyncio.wait churn (#1165)."""
    frame_count = 200
    chunks = (
        [b'data: {"type":"session","sessionId":"s1"}\n\n']
        + [f'data: {{"type":"text_delta","turnId":1,"delta":"d{i}"}}\n\n'.encode() for i in range(frame_count)]
        + [b'data: {"type":"turn_end","turnId":1,"text":"ok","aborted":false}\n\n']
    )

    wait_calls = 0
    real_wait = asyncio.wait

    async def counting_wait(*args: Any, **kwargs: Any) -> Any:
        nonlocal wait_calls
        wait_calls += 1
        return await real_wait(*args, **kwargs)

    monkeypatch.setattr(asyncio, "wait", counting_wait)
    transport = _SseTransport(chunks, hang=False, prompt_hangs=False)
    events = [event async for event in _stream_client(transport).stream_prompt("s1", "hello")]
    assert len(events) == frame_count + 2
    assert events[-1]["type"] == "turn_end"
    assert wait_calls <= 2, f"expected at most 2 asyncio.wait calls for handshake, got {wait_calls}"


@pytest.mark.asyncio
async def test_stream_prompt_closes_pending_next_event_when_prompt_accepts_first() -> None:
    """When prompt completes while next_event is still pending, closing mid-wait cancels next_event cleanly (#1165)."""
    transport = _SseTransport([STREAM_FRAMES[0]], hang=True, prompt_hangs=False, frame_delay=0.05)
    stream = _stream_client(transport).stream_prompt("s1", "hello")
    # Let prompt_task resolve while the delayed first SSE frame is still pending inside next_event.
    task = asyncio.ensure_future(anext(stream))
    await asyncio.sleep(0.01)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    await stream.aclose()
    assert transport.stream.closed


@pytest.mark.asyncio
async def test_stream_prompt_raises_when_feed_ends_after_prompt_accepted_without_terminal() -> None:
    """If feed closes with no terminal frame after prompt_ok becomes True, raise with prompt error detail (#1165)."""
    transport = _SseTransport(
        [b'data: {"type":"session","sessionId":"s1"}\n\n', b'data: {"type":"text_delta","turnId":1,"delta":"hi"}\n\n'],
        hang=False,
        prompt_hangs=False,
        prompt_error="upstream dropped",
        frame_delay=0.02,
    )
    with pytest.raises(RuntimeError, match="ended before turn_end/error: upstream dropped"):
        [event async for event in _stream_client(transport).stream_prompt("s1", "hello")]


@pytest.mark.asyncio
@pytest.mark.parametrize("kwargs", [{}, {"request_id": None}], ids=["omitted", "none"])
async def test_stream_prompt_omits_request_id_when_unset(kwargs: dict[str, Any]) -> None:
    """stream_prompt omits request_id from POST /prompt when omitted or None (#1397)."""
    transport = _SseTransport(STREAM_FRAMES, hang=False, prompt_hangs=False)
    events = [event async for event in _stream_client(transport).stream_prompt("s1", "hello", **kwargs)]
    assert events[-1]["type"] == "turn_end"
    assert transport.prompt_bodies == [{"message": "hello"}]
    assert "request_id" not in transport.prompt_bodies[0]


@pytest.mark.asyncio
async def test_stream_prompt_forwards_request_id() -> None:
    """stream_prompt forwards request_id in POST /prompt when provided (#1397)."""
    transport = _SseTransport(STREAM_FRAMES, hang=False, prompt_hangs=False)
    events = [
        event async for event in _stream_client(transport).stream_prompt("s1", "hello", request_id="req-stream-1")
    ]
    assert events[-1]["type"] == "turn_end"
    assert transport.prompt_bodies == [{"message": "hello", "request_id": "req-stream-1"}]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "replay_kwargs",
    [
        {"prompt_replayed": True},
        {"prompt_replayed_header": True},
    ],
    ids=["json_flag", "header"],
)
async def test_stream_prompt_synthesizes_turn_end_on_completed_replay(replay_kwargs: dict[str, Any]) -> None:
    """Completed replay over an idle hanging SSE feed yields synthesized turn_end and closes feed."""
    transport = _SseTransport(
        [STREAM_FRAMES[0], b": keepalive\n\n"],
        hang=True,
        prompt_hangs=False,
        prompt_text="cached reply",
        **replay_kwargs,
    )

    async def _collect() -> list[dict[str, Any]]:
        return [event async for event in _stream_client(transport).stream_prompt("s1", "hello", request_id="req-1")]

    events = await asyncio.wait_for(_collect(), timeout=1.0)
    assert events[-1] == {
        "type": "turn_end",
        "turnId": None,
        "text": "cached reply",
        "aborted": False,
        "replayed": True,
    }
    assert transport.stream.closed


@pytest.mark.asyncio
async def test_stream_prompt_completed_replay_ignores_foreign_turn_end() -> None:
    """When another turn ends while our replayed prompt is gated, yield our cached turn_end, not theirs."""
    gate = asyncio.Event()
    transport = _SseTransport(
        STREAM_FRAMES,
        hang=False,
        prompt_hangs=False,
        prompt_gate=gate,
        prompt_replayed=True,
        prompt_text="cached replay text",
    )
    stream = _stream_client(transport).stream_prompt("s1", "hello", request_id="req-1")
    assert (await anext(stream))["type"] == "session"
    assert (await anext(stream))["type"] == "text_delta"
    assert (await anext(stream))["type"] == "turn_start"
    pending = asyncio.ensure_future(anext(stream))  # foreign turn_end arrived before prompt verdict
    await asyncio.sleep(0.05)
    assert not pending.done()  # blocked on prompt verdict, never returning foreign turn_end
    gate.set()
    terminal = await asyncio.wait_for(pending, timeout=1.0)
    assert terminal == {
        "type": "turn_end",
        "turnId": None,
        "text": "cached replay text",
        "aborted": False,
        "replayed": True,
    }
    with pytest.raises(StopAsyncIteration):
        await anext(stream)
    assert transport.stream.closed


@pytest.mark.asyncio
@pytest.mark.parametrize("prompt_replayed", [None, False], ids=["replayed_absent", "replayed_false"])
async def test_stream_prompt_preserves_live_streaming_for_non_replayed_turn(prompt_replayed: bool | None) -> None:
    """Normal or in-flight coalesced turn (replayed absent/False) streams live SSE frames unchanged."""
    transport = _SseTransport(
        STREAM_FRAMES,
        hang=False,
        prompt_hangs=False,
        prompt_replayed=prompt_replayed,
    )
    events = [event async for event in _stream_client(transport).stream_prompt("s1", "hello", request_id="req-1")]
    assert [event["type"] for event in events] == ["session", "text_delta", "turn_start", "turn_end"]
    assert events[1]["delta"] == "hé"
    assert events[3]["text"] == "hi"
    assert "replayed" not in events[3]


@pytest.mark.asyncio
async def test_stream_prompt_yields_delayed_replay_after_feed_eof() -> None:
    """When SSE feed hits EOF while a replayed prompt is still pending, yield the delayed replay."""
    gate = asyncio.Event()
    transport = _SseTransport(
        [STREAM_FRAMES[0]],
        hang=False,
        prompt_hangs=False,
        prompt_gate=gate,
        prompt_replayed=True,
        prompt_text="cached after eof",
    )
    stream = _stream_client(transport).stream_prompt("s1", "hello", request_id="req-eof")
    assert (await anext(stream))["type"] == "session"
    pending = asyncio.ensure_future(anext(stream))
    await asyncio.sleep(0.05)
    assert not pending.done()
    gate.set()
    terminal = await asyncio.wait_for(pending, timeout=1.0)
    assert terminal == {
        "type": "turn_end",
        "turnId": None,
        "text": "cached after eof",
        "aborted": False,
        "replayed": True,
    }
    with pytest.raises(StopAsyncIteration):
        await anext(stream)
    assert transport.stream.closed


@pytest.mark.asyncio
async def test_stream_prompt_raises_on_feed_eof_when_delayed_prompt_is_not_replayed() -> None:
    """When SSE feed hits EOF and a pending non-replayed prompt finishes, raise RuntimeError."""
    gate = asyncio.Event()
    transport = _SseTransport(
        [STREAM_FRAMES[0]],
        hang=False,
        prompt_hangs=False,
        prompt_gate=gate,
        prompt_replayed=False,
    )
    stream = _stream_client(transport).stream_prompt("s1", "hello", request_id="req-eof-miss")
    assert (await anext(stream))["type"] == "session"
    pending = asyncio.ensure_future(anext(stream))
    await asyncio.sleep(0.05)
    assert not pending.done()
    gate.set()
    with pytest.raises(RuntimeError, match="ended before turn_end/error"):
        await asyncio.wait_for(pending, timeout=1.0)
    assert transport.stream.closed


@pytest.mark.asyncio
async def test_stream_prompt_does_not_stall_on_feed_eof_during_live_request_id_turn(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When SSE feed hits EOF during a live request_id turn, bound the wait and cancel the prompt."""
    monkeypatch.setattr(pi_sidecar_client, "_EOF_REPLAY_GRACE_SECONDS", 0.05)
    transport = _SseTransport(STREAM_FRAMES[:1], hang=False, prompt_hangs=True)

    async def _consume() -> None:
        async for _ in _stream_client(transport).stream_prompt("s1", "hello", request_id="req-live-eof"):
            pass

    with pytest.raises(RuntimeError, match="ended before turn_end/error"):
        await asyncio.wait_for(_consume(), timeout=1.0)
    assert transport.prompt_cancelled is True
    assert transport.stream.closed is True


class TestLogLevelFromEnv:
    """PI_SIDECAR_LOG_LEVEL must never make the client unimportable (rootcoz#453).

    The read happens at import time, so each case runs in a fresh interpreter.
    """

    @staticmethod
    def _import_level(value: str | None) -> "subprocess.CompletedProcess[str]":
        env = {k: v for k, v in os.environ.items() if k != "PI_SIDECAR_LOG_LEVEL"}
        # The fresh interpreter has no installed copy of this tree — point it at the source.
        client_root = str(Path(pi_sidecar_client.__file__).parent.parent)
        env["PYTHONPATH"] = os.pathsep.join(filter(None, [client_root, env.get("PYTHONPATH")]))
        if value is not None:
            env["PI_SIDECAR_LOG_LEVEL"] = value
        return subprocess.run(  # noqa: S603 - fixed argv, no shell
            [sys.executable, "-c", "import pi_sidecar_client as c; print(c.logger.level)"],
            capture_output=True,
            text=True,
            env=env,
            timeout=60,
            check=False,
        )

    @pytest.mark.parametrize(
        ("value", "expected_level"),
        [
            ("info", "20"),  # the documented spelling for this variable
            ("debug", "10"),
            ("warning", "30"),
            ("WARN", "30"),
            ("INFO", "20"),  # upper case keeps working
            ("Info", "20"),
        ],
    )
    def test_accepts_any_case(self, value: str, expected_level: str) -> None:
        result = self._import_level(value)
        assert result.returncode == 0, result.stderr
        assert result.stdout.strip() == expected_level
        assert "PI_SIDECAR_LOG_LEVEL" not in result.stderr

    @pytest.mark.parametrize("value", ["verbos", "inf o", ""])
    def test_invalid_value_falls_back_to_info(self, value: str) -> None:
        result = self._import_level(value)
        assert result.returncode == 0, "an unusable env var must not break the import"
        assert result.stdout.strip() == "20"
        if value.strip():
            assert "PI_SIDECAR_LOG_LEVEL" in result.stderr, "the warning must name the variable"


class TestPerfAndDedupR2:
    """Regression tests for #1250 and #1257 (redaction fast paths, debug guards, validation dedup)."""

    def test_redact_api_key_fast_paths_match_dp(self) -> None:
        key = "sk-secret-12345"
        # Shorter than api_key -> unchanged
        assert pi_sidecar_client._redact_api_key("short", key) == "short"
        # No "%" or "\\" -> literal replacement
        assert pi_sidecar_client._redact_api_key(f"err: {key} and {key}", key) == "err: [redacted] and [redacted]"
        # Oversized still omitted even without "%" or "\\"
        huge = "a" * (pi_sidecar_client.MAX_ERROR_DETAIL_LENGTH + 1)
        assert pi_sidecar_client._redact_api_key(huge, key) == "[error detail omitted]"
        # Percent/JSON-escaped still redacted by DP
        assert pi_sidecar_client._redact_api_key("err: sk%2Dsecret-12345", key) == "err: [redacted]"
        unicode_key = "sk-caf\u00e9-12345"
        assert pi_sidecar_client._redact_api_key(r"err: sk-caf\u00e9-12345", unicode_key) == "err: [redacted]"

    @pytest.mark.asyncio
    async def test_info_level_skips_debug_redaction(self, monkeypatch: pytest.MonkeyPatch) -> None:
        client = SidecarClient(base_url="http://127.0.0.1:9999")
        try:
            create_resp = _mock_response(201, {"session_id": "s-once"})
            prompt_resp = _mock_response(200, {"text": "ok", "usage": {}})
            delete_resp = _mock_response(200, {"deleted": True})
            client._client.post = AsyncMock(side_effect=[create_resp, prompt_resp])
            client._client.delete = AsyncMock(return_value=delete_resp)
            monkeypatch.setattr(pi_sidecar_client, "get_sidecar_client", lambda: client)

            redact_calls = 0
            orig_redact = pi_sidecar_client._redact_api_key

            def spy_redact(value: str, api_key: str | None) -> str:
                nonlocal redact_calls
                redact_calls += 1
                return orig_redact(value, api_key)

            monkeypatch.setattr(pi_sidecar_client, "_redact_api_key", spy_redact)
            prev_level = pi_sidecar_client.logger.level
            pi_sidecar_client.logger.setLevel(logging.INFO)
            try:
                res = await call_ai_once(
                    "hello",
                    ai_provider="gemini",
                    ai_model="gemini-2.5-pro",
                    api_key="synthetic-test-key-value",  # pragma: allowlist secret — synthetic test fixture
                )
            finally:
                pi_sidecar_client.logger.setLevel(prev_level)

            assert res.success is True
            assert res.text == "ok"
            # Only the 2 INFO-level redactions in Session created (not 17 DEBUG redactions)
            assert redact_calls == 2
        finally:
            await client.close()

    @pytest.mark.asyncio
    async def test_call_ai_once_dispatches_through_replaced_call_ai(self, monkeypatch: pytest.MonkeyPatch) -> None:
        client = SidecarClient(base_url="http://127.0.0.1:9999")
        delete_mock = AsyncMock()
        monkeypatch.setattr(client, "delete_session", delete_mock)
        monkeypatch.setattr(pi_sidecar_client, "get_sidecar_client", lambda: client)
        fake_call_ai = AsyncMock(return_value=AIResult(success=True, text="intercepted", session_id="s-hook"))
        monkeypatch.setattr(pi_sidecar_client, "call_ai", fake_call_ai)
        try:
            res = await call_ai_once("hi", ai_provider="gemini", ai_model="flash")
            assert res.success is True
            assert res.text == "intercepted"
            assert res.session_id is None
            fake_call_ai.assert_awaited_once()
            delete_mock.assert_awaited_once_with("s-hook")
        finally:
            await client.close()

    @pytest.mark.asyncio
    async def test_call_ai_honors_class_level_create_session_patch(self, monkeypatch: pytest.MonkeyPatch) -> None:
        client = SidecarClient(base_url="http://127.0.0.1:9999")
        client._client.post = AsyncMock(return_value=_mock_response(200, {"text": "ok", "usage": {}}))
        monkeypatch.setattr(pi_sidecar_client, "get_sidecar_client", lambda: client)
        class_create = AsyncMock(return_value="s-class-patched")
        monkeypatch.setattr(SidecarClient, "create_session", class_create)
        try:
            res = await call_ai(
                "hi",
                ai_provider="gemini",
                ai_model="flash",
                api_key="synthetic-test-key-value",  # pragma: allowlist secret — synthetic test fixture
            )
            assert res.success is True
            assert res.session_id == "s-class-patched"
            class_create.assert_awaited_once()
            # Only /sessions/s-class-patched/prompt was posted, never /sessions
            client._client.post.assert_awaited_once()
            assert client._client.post.call_args[0][0] == "/sessions/s-class-patched/prompt"
        finally:
            await client.close()

    def test_extract_error_detail_variants(self) -> None:
        assert pi_sidecar_client._extract_error_detail(_mock_response(400, {"error": "bad"}), "fb") == "bad"
        obj_resp = httpx.Response(400, json={"error": {"message": "x"}})
        # Session creation keeps string-only extraction; prompt preserves original non-string payload value
        assert pi_sidecar_client._extract_error_detail(obj_resp, "fb", require_str=True) == obj_resp.text
        assert pi_sidecar_client._extract_error_detail(obj_resp, "fb", require_str=False) == {"message": "x"}
        null_resp = httpx.Response(400, json={"error": None})
        assert pi_sidecar_client._extract_error_detail(null_resp, "fb", require_str=True) == null_resp.text
        assert pi_sidecar_client._extract_error_detail(null_resp, "fb", require_str=False) is None
        raw_resp = httpx.Response(502, text="bad gateway")
        assert pi_sidecar_client._extract_error_detail(raw_resp, "fb") == "bad gateway"
        empty_resp = httpx.Response(500, text="")
        assert pi_sidecar_client._extract_error_detail(empty_resp, "HTTP 500") == "HTTP 500"


@contextmanager
def _thinking_loopback_server() -> Generator[tuple[str, list[dict[str, Any]]], None, None]:
    """Local HTTP server handling POST /sessions, POST /sessions/:id/prompt, and DELETE /sessions/:id."""
    received: list[dict[str, Any]] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length)) if length else {}
            received.append({"method": "POST", "path": self.path, "body": body})
            if self.path == "/sessions":
                payload = json.dumps({
                    "session_id": "sess-loopback",
                    "thinking_level": body.get("thinking_level", "off"),
                }).encode()
                status = 201
            else:
                payload = json.dumps({"text": "done", "usage": {}, "stop_reason": "stop"}).encode()
                status = 200
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_DELETE(self) -> None:
            received.append({"method": "DELETE", "path": self.path})
            payload = b'{"deleted":true,"existed":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format: str, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", received
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


class TestThinkingLevel:
    """Focused tests for THINKING_LEVELS and thinking_level validation & forwarding (#1715)."""

    def test_thinking_levels_constant_exported(self) -> None:
        assert THINKING_LEVELS == ("off", "minimal", "low", "medium", "high", "xhigh", "max")
        assert "THINKING_LEVELS" in pi_sidecar_client.__all__

    @pytest.mark.asyncio
    async def test_create_session_omits_thinking_level_when_none(self) -> None:
        with session_server() as (url, received):
            async with SidecarClient(base_url=url) as client:
                session_id = await client.create_session(
                    provider="google",
                    model="gemini-2.5-flash",
                    system_prompt="hi",
                )
        assert session_id == "sess-key"
        assert len(received) == 1
        assert "thinking_level" not in received[0]["body"]

    @pytest.mark.asyncio
    @pytest.mark.parametrize("level", THINKING_LEVELS)
    async def test_create_session_forwards_valid_thinking_level(self, level: str) -> None:
        with session_server() as (url, received):
            async with SidecarClient(base_url=url) as client:
                session_id = await client.create_session(
                    provider="google",
                    model="gemini-2.5-pro",
                    system_prompt="hi",
                    thinking_level=level,
                )
        assert session_id == "sess-key"
        assert len(received) == 1
        assert received[0]["body"]["thinking_level"] == level

    @pytest.mark.asyncio
    @pytest.mark.parametrize("bad", ["", "   ", "HIGH", " medium ", "ultra", 123, True])
    async def test_create_session_rejects_invalid_thinking_level_before_http(self, bad: Any) -> None:
        with session_server() as (url, received):
            async with SidecarClient(base_url=url) as client:
                with pytest.raises(ValueError, match="Invalid thinking_level"):
                    await client.create_session(
                        provider="google",
                        model="gemini-2.5-pro",
                        system_prompt="hi",
                        thinking_level=bad,
                    )
        assert received == []

    @pytest.mark.asyncio
    async def test_call_ai_forwards_thinking_level_over_http(self) -> None:
        with _thinking_loopback_server() as (url, received):
            async with SidecarClient(base_url=url) as client:
                with patch("pi_sidecar_client.get_sidecar_client", return_value=client):
                    result = await call_ai(
                        "analyze",
                        ai_provider="gemini",
                        ai_model="gemini-2.5-pro",
                        thinking_level="high",
                    )
        assert result.success is True
        assert result.session_id == "sess-loopback"
        assert received[0]["path"] == "/sessions"
        assert received[0]["body"]["thinking_level"] == "high"
        assert received[1]["path"] == "/sessions/sess-loopback/prompt"

    @pytest.mark.asyncio
    async def test_call_ai_omits_thinking_level_over_http_when_none(self) -> None:
        with _thinking_loopback_server() as (url, received):
            async with SidecarClient(base_url=url) as client:
                with patch("pi_sidecar_client.get_sidecar_client", return_value=client):
                    result = await call_ai("analyze", ai_provider="gemini", ai_model="gemini-2.5-flash")
        assert result.success is True
        assert received[0]["path"] == "/sessions"
        assert "thinking_level" not in received[0]["body"]

    @pytest.mark.asyncio
    async def test_call_ai_keeps_legacy_create_session_adapter_working_when_omitted(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        with _thinking_loopback_server() as (url, received):
            async with SidecarClient(base_url=url) as client:

                async def legacy_create_session(
                    self: SidecarClient,
                    *,
                    provider: str,
                    model: str,
                    system_prompt: str,
                    cwd: str = "",
                    agent_dir: str | None = None,
                    custom_tools: list | None = None,
                    tools: list[str] | None = None,
                    api_key: str | None = None,
                ) -> str:
                    return "sess-legacy"

                monkeypatch.setattr(SidecarClient, "create_session", legacy_create_session)
                with patch("pi_sidecar_client.get_sidecar_client", return_value=client):
                    result = await call_ai("analyze", ai_provider="gemini", ai_model="gemini-2.5-flash")
        assert result.success is True
        assert result.session_id == "sess-legacy"
        assert received[0]["path"] == "/sessions/sess-legacy/prompt"

    @pytest.mark.asyncio
    async def test_call_ai_once_keeps_legacy_call_ai_adapter_working_when_omitted(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        with _thinking_loopback_server() as (url, received):
            async with SidecarClient(base_url=url) as client:

                async def legacy_call_ai(
                    prompt: str,
                    *,
                    ai_provider: str = "",
                    ai_model: str = "",
                    cwd: str | None = None,
                    agent_dir: str | None = None,
                    system_prompt: str = "",
                    ai_call_timeout: int | None = None,
                    session_id: str | None = None,
                    custom_tools: list | None = None,
                    tools: list[str] | None = None,
                    api_key: str | None = None,
                ) -> AIResult:
                    return AIResult(success=True, text="legacy-ok", session_id="sess-legacy-once")

                monkeypatch.setattr(pi_sidecar_client, "call_ai", legacy_call_ai)
                with patch("pi_sidecar_client.get_sidecar_client", return_value=client):
                    result = await call_ai_once("summarize", ai_provider="gemini", ai_model="gemini-2.5-flash")
        assert result.success is True
        assert result.text == "legacy-ok"
        assert result.session_id is None
        assert received == [{"method": "DELETE", "path": "/sessions/sess-legacy-once"}]

    @pytest.mark.asyncio
    @pytest.mark.parametrize("bad", ["", "ultra", "MEDIUM", 42])
    async def test_call_ai_rejects_invalid_thinking_level_without_network(self, bad: Any) -> None:
        with _thinking_loopback_server() as (url, received):
            async with SidecarClient(base_url=url) as client:
                with patch("pi_sidecar_client.get_sidecar_client", return_value=client):
                    result = await call_ai(
                        "analyze",
                        ai_provider="gemini",
                        ai_model="gemini-2.5-pro",
                        thinking_level=bad,
                    )
        assert result.success is False
        assert result.error is not None and "Invalid thinking_level" in result.error
        assert received == []

    @pytest.mark.asyncio
    async def test_call_ai_reuse_rejects_thinking_level_without_prompt(self) -> None:
        with _thinking_loopback_server() as (url, received):
            async with SidecarClient(base_url=url) as client:
                with patch("pi_sidecar_client.get_sidecar_client", return_value=client):
                    result = await call_ai(
                        "follow up",
                        session_id="existing-sess",
                        thinking_level="low",
                    )
        assert result.success is False
        assert result.session_id == "existing-sess"
        assert result.error == "thinking_level cannot be supplied with an existing session_id"
        assert received == []

    @pytest.mark.asyncio
    async def test_call_ai_once_forwards_thinking_level_over_http(self) -> None:
        with _thinking_loopback_server() as (url, received):
            async with SidecarClient(base_url=url) as client:
                with patch("pi_sidecar_client.get_sidecar_client", return_value=client):
                    result = await call_ai_once(
                        "summarize",
                        ai_provider="gemini",
                        ai_model="gemini-2.5-pro",
                        thinking_level="medium",
                    )
        assert result.success is True
        assert result.session_id is None
        assert [r["method"] for r in received] == ["POST", "POST", "DELETE"]
        assert received[0]["path"] == "/sessions"
        assert received[0]["body"]["thinking_level"] == "medium"
        assert received[1]["path"] == "/sessions/sess-loopback/prompt"
        assert received[2]["path"] == "/sessions/sess-loopback"

    @pytest.mark.asyncio
    @pytest.mark.parametrize("bad", ["", "bogus", False])
    async def test_call_ai_once_rejects_invalid_thinking_level_without_network(self, bad: Any) -> None:
        with _thinking_loopback_server() as (url, received):
            async with SidecarClient(base_url=url) as client:
                with patch("pi_sidecar_client.get_sidecar_client", return_value=client):
                    result = await call_ai_once(
                        "summarize",
                        ai_provider="gemini",
                        ai_model="gemini-2.5-pro",
                        thinking_level=bad,
                    )
        assert result.success is False
        assert result.error is not None and "Invalid thinking_level" in result.error
        assert received == []
