"""Tests for pi_sidecar_client with mocked responses and a local HTTP request test."""

import asyncio
import json
from collections.abc import AsyncIterator, Callable, Generator, Iterator
from contextlib import AbstractContextManager, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from time import perf_counter
from typing import Any
from unittest.mock import AsyncMock, patch
from urllib.parse import quote

import httpx
import pytest

import pi_sidecar_client
from pi_sidecar_client import (
    AIResult,
    SidecarClient,
    _redact_api_key,
    call_ai,
    call_ai_once,
)


@contextmanager
def _loopback_server(
    route: Callable[[str, str, dict | None], tuple[int, object] | None],
) -> Generator[tuple[str, list[dict]], None, None]:
    """Local JSON HTTP server. route(method, path, request_body) -> (status, payload),
    or None to answer 404. Every request is recorded with method, path, body and
    the Authorization header."""
    received: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def _dispatch(self, method: str) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length)) if length else None
            received.append({
                "method": method,
                "path": self.path,
                "body": body,
                "authorization": self.headers.get("Authorization"),
            })
            result = route(method, self.path, body)
            if result is None:
                self.send_error(404)
                return
            status, payload = result
            data = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            self._dispatch("GET")

        def do_POST(self) -> None:
            self._dispatch("POST")

        def do_DELETE(self) -> None:
            self._dispatch("DELETE")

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


def session_server() -> AbstractContextManager[tuple[str, list[dict]]]:
    """Accepts POST /sessions and answers with a fixed session id."""
    return _loopback_server(lambda m, p, b: (200, {"session_id": "sess-key"}) if p == "/sessions" else None)


@contextmanager
def key_models_server(
    status: int = 200, *, listing_supported: bool = True, empty: bool = False
) -> Generator[tuple[str, list[dict]], None, None]:
    def route(method: str, path: str, body: dict | None) -> tuple[int, object]:
        assert body is not None
        key = body["api_key"]
        if status == 200:
            return (
                200,
                {
                    "models": [] if empty else [{"id": "key-only-839", "provider": "openai"}],
                    "modelListingSupported": listing_supported,
                },
            )
        return status, {"error": f"unauthorized {key} {quote(key, safe='')} {json.dumps(key)[1:-1]}"}

    with _loopback_server(route) as (url, received):
        yield url, received


# ---------------------------------------------------------------------------
# 2. SidecarClient methods (mock HTTP)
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
                "method": "POST",
                "path": "/models/for-api-key",
                "body": {"provider": "openai", "api_key": key},
                "authorization": None,
            }
        ]
        assert all(part not in str(log_debug.call_args_list) for part in (key, quote(key, safe="")))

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

    # -- get_model_provider_status --
    @pytest.mark.parametrize(
        ("provider", "path"),
        [
            ("google", "/models/google/status"),
            ("google-vertex-claude", "/models/google-vertex-claude/status"),
            ("weird/provider", "/models/weird%2Fprovider/status"),
        ],
        ids=["plain", "hyphenated", "reserved-characters"],
    )
    async def test_client_get_model_provider_status(self, client: SidecarClient, provider: str, path: str) -> None:
        """Provider ids must be forwarded URL-encoded in the request path."""
        status = {"provider": provider, "registered": True, "modelCount": 1, "authStatus": None, "authCheck": None}
        mock_resp = _mock_response(200, status)
        client._client.get = AsyncMock(return_value=mock_resp)

        result = await client.get_model_provider_status(provider)
        assert result == status
        client._client.get.assert_awaited_once_with(path)

    # -- create_session --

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

    @pytest.mark.parametrize(
        ("key", "secret"),
        [
            ('séc-ret"', 'séc-ret"'),
            ('séc-ret"', json.dumps('séc-ret"')[1:-1]),
            ('séc-ret"', quote('séc-ret"', safe="").lower()),
            ('séc-ret"', json.dumps('séc-ret"', ensure_ascii=True)[1:-1].replace("00e9", "00E9")),
            ('a"é', 'a\\"é'),
        ],
        ids=["raw", "json", "url", "unicode", "mixed-json"],
    )
    async def test_create_session_preserves_sanitized_http_error(
        self, client: SidecarClient, key: str, secret: str
    ) -> None:
        """HTTP error details are surfaced, but the key never leaks in any encoding."""
        client._client.post = AsyncMock(return_value=_mock_response(422, {"error": f"Unsupported model: {secret}"}))

        with patch.object(pi_sidecar_client.logger, "error") as log_error:
            with pytest.raises(RuntimeError) as exc_info:
                await client.create_session(provider="google", model="flash", system_prompt="hi", api_key=key)

        assert str(exc_info.value) == "Sidecar session creation failed (HTTP 422): Unsupported model: [redacted]"
        assert secret not in str(exc_info.value)
        assert secret not in str(log_error.call_args_list)
        assert key not in str(log_error.call_args_list)

    @pytest.mark.parametrize(
        ("key", "message", "outcome"),
        [
            ("", "Invalid api_key: blank", "blank"),
            ("   ", "Invalid api_key: blank", "blank"),
            ("\u00a0\ufeff\u2003", "Invalid api_key: blank", "blank"),
            ("a\ud800b", "Invalid api_key: unpaired Unicode surrogate", "malformed"),
            ("x" * 1025, "Invalid api_key: exceeds 1024 characters", "oversized"),
            ("x" * 100_000, "Invalid api_key: exceeds 1024 characters", "oversized"),
        ],
        ids=["empty", "spaces", "unicode-whitespace", "surrogate", "oversized", "huge"],
    )
    async def test_create_session_rejects_invalid_api_key_before_http(
        self, client: SidecarClient, key: str, message: str, outcome: str
    ) -> None:
        client._client.post = AsyncMock()
        with patch.object(pi_sidecar_client.logger, "debug") as log_debug:
            with pytest.raises(ValueError, match=f"^{message}$") as exc_info:
                await client.create_session(provider="google", model="flash", system_prompt="hi", api_key=key)
        client._client.post.assert_not_awaited()
        log_debug.assert_called_once_with("API key validation: outcome=%s", outcome)
        if key.strip():
            assert key not in str(exc_info.value)
            assert key not in str(log_debug.call_args_list)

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
        assert result.replayed is False

        # A lower-bound cost keeps its partial flag; an older sidecar omits it (complete total).
        partial = _mock_response(
            200,
            {
                "text": "Hello!",
                "usage": {"input_tokens": 10, "output_tokens": 20, "cost_usd": 1.25, "cost_partial": True},
            },
        )
        client._client.post = AsyncMock(return_value=partial)
        result = await client.prompt("sess-1", "hi")
        assert result.usage is not None
        assert result.usage.cost_partial is True, "callers must be able to tell a lower bound from a total"

        legacy = _mock_response(200, {"text": "Hello!", "usage": {"input_tokens": 1, "cost_usd": 2.0}})
        client._client.post = AsyncMock(return_value=legacy)
        result = await client.prompt("sess-1", "hi")
        assert result.usage is not None
        assert result.usage.cost_partial is False

    @pytest.mark.parametrize(
        ("status", "payload", "success", "text", "stop_reason", "error"),
        [
            (500, {"error": "internal error"}, False, "internal error", None, "internal error"),
            (
                200,
                {
                    "text": "partial output",
                    "usage": {"input_tokens": 10, "output_tokens": 5},
                    "error": "provider exploded",
                    "stop_reason": "error",
                },
                False,
                "partial output",
                "error",
                "provider exploded",
            ),
            (
                200,
                {"error": "provider unavailable", "text": ""},
                False,
                "provider unavailable",
                None,
                "provider unavailable",
            ),
            (200, {"text": "", "usage": {"input_tokens": 10, "output_tokens": 0}}, True, "", None, None),
            (200, {"text": "hi"}, True, "hi", None, None),
        ],
        ids=["http-500", "error-field-with-stop-error", "error-only", "empty-text", "missing-stop-reason"],
    )
    async def test_client_prompt_error_and_edge_payloads(
        self,
        client: SidecarClient,
        status: int,
        payload: dict[str, Any],
        success: bool,
        text: str,
        stop_reason: str | None,
        error: str | None,
    ) -> None:
        """Partial text + error must not look like a clean end_turn; minimal payloads stay usable."""
        client._client.post = AsyncMock(return_value=_mock_response(status, payload))

        result = await client.prompt("sess-1", "hi")
        assert result.success is success
        assert result.text == text
        assert result.stop_reason == stop_reason
        assert result.error == error
        if "usage" in payload:
            assert result.usage is not None
            assert result.usage.input_tokens == payload["usage"]["input_tokens"]

    # -- prompt request_id (#1397) --
    @pytest.mark.parametrize(
        "kwargs",
        [{}, {"request_id": None}, {"request_id": "req-123"}],
        ids=["omitted", "none", "set"],
    )
    async def test_client_prompt_request_id_payload(self, client: SidecarClient, kwargs: dict[str, Any]) -> None:
        """request_id is omitted from the JSON payload when unset, included when supplied."""
        client._client.post = AsyncMock(return_value=_mock_response(200, {"text": "Hello!"}))

        result = await client.prompt("sess-1", "hi", **kwargs)

        assert result.success is True
        body = client._client.post.call_args.kwargs["json"]
        expected = {"message": "hi"}
        if kwargs.get("request_id") is not None:
            expected["request_id"] = kwargs["request_id"]
        assert body == expected


# ---------------------------------------------------------------------------
# 3. Convenience functions (mock client)
# ---------------------------------------------------------------------------


class TestConvenienceFunctions:
    @pytest.fixture()
    def mock_client(self) -> Iterator[AsyncMock]:
        """Patch get_sidecar_client to return a fully-mocked SidecarClient."""
        client = AsyncMock(spec=SidecarClient)
        with patch("pi_sidecar_client.get_sidecar_client", return_value=client):
            yield client

    # -- call_ai creates session --
    @pytest.mark.parametrize("api_key", [None, "synthetic-session-key"])
    async def test_call_ai_creates_session_and_forwards_key(self, mock_client: AsyncMock, api_key: str | None) -> None:
        mock_client.create_session.return_value = "sess-new"
        mock_client.prompt.return_value = AIResult(success=True, text="ok")

        result = await call_ai("hello", ai_provider="gemini", ai_model="gemini-2.5-pro", api_key=api_key)

        mock_client.create_session.assert_awaited_once()
        mock_client.prompt.assert_awaited_once_with("sess-new", "hello", timeout=None)
        assert mock_client.create_session.call_args.kwargs["api_key"] == api_key
        assert mock_client.prompt.call_args.kwargs == {"timeout": None}
        assert result.success is True
        assert result.session_id == "sess-new"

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

    # -- call_ai_once deletes session --
    @pytest.mark.parametrize("api_key", [None, "synthetic-session-key"])
    async def test_call_ai_once_deletes_session_and_forwards_key(
        self, mock_client: AsyncMock, api_key: str | None
    ) -> None:
        mock_client.create_session.return_value = "sess-once-key"
        mock_client.prompt.return_value = AIResult(success=True, text="done")

        result = await call_ai_once("hello", api_key=api_key)

        assert result.success is True
        assert result.session_id is None  # cleared after cleanup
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

    async def test_call_ai_exception_redacts_key_in_result_and_logs(self, mock_client: AsyncMock) -> None:
        key = "synthetic-secret-key"
        mock_client.create_session.return_value = "sess-key-error"
        mock_client.prompt.side_effect = RuntimeError(f"provider rejected {key}")

        with patch.object(pi_sidecar_client.logger, "error") as log_error:
            result = await call_ai("hello", api_key=key)

        assert not result.success
        assert result.text == result.error == "provider rejected [redacted]"
        mock_client.delete_session.assert_awaited_once_with("sess-key-error")
        assert key not in str(log_error.call_args_list)
        assert "provider rejected [redacted]" in str(log_error.call_args_list)

    @pytest.mark.parametrize(
        ("key", "secret"),
        [
            ('synthetic-"secret-key', json.dumps('synthetic-"secret-key')[1:-1]),
            ('a"é', 'a\\"é'),
            ("séc-ret", json.dumps("séc-ret", ensure_ascii=True)[1:-1].replace("00e9", "00E9")),
        ],
        ids=["json-escaped", "mixed-json", "unicode-escaped"],
    )
    async def test_call_ai_redacts_key_variants_in_prompt_error(
        self, mock_client: AsyncMock, key: str, secret: str
    ) -> None:
        mock_client.create_session.return_value = "sess-key-error"
        mock_client.prompt.return_value = AIResult(success=False, text=f"rejected {secret}", error=f"rejected {secret}")

        with patch.object(pi_sidecar_client.logger, "error") as log_error:
            result = await call_ai("hello", api_key=key)

        assert result.text == result.error == "rejected [redacted]"
        assert key not in (result.text, result.error)
        assert secret not in (result.text, result.error)
        assert key not in str(log_error.call_args_list)
        assert secret not in str(log_error.call_args_list)


# ---------------------------------------------------------------------------
# 5. Utility functions
# ---------------------------------------------------------------------------


class TestUtilityFunctions:
    @pytest.mark.parametrize(
        ("key", "secret"),
        [
            ('a"é', 'a\\"é'),
            ('a"é', "a%22%C3%A9"),
            ("Ab", "%41b"),
            ('a"é', 'a\\"%c3%a9'),
            ('a"é', "a%22\\u00e9"),
            ("\\" * 64 + "X", "\\" * 64 + "Y"),
            ("😀", "\\uD83D\\uDE00"),
            ("é", "\\uD800"),
            ("Ab", "Ab"),
        ],
    )
    def test_redact_key_variants(self, key: str, secret: str) -> None:
        expected = secret if key == "\\" * 64 + "X" or secret == "\\uD800" else "[redacted]"
        assert _redact_api_key(secret, key) == expected

    def test_redact_repeated_backslash_near_match(self) -> None:
        key = "\\" * 128 + "X"
        value = ("\\" * 128 + "Y") * 100
        assert _redact_api_key(value, key) == "[error detail omitted]"

    def test_redact_max_key_near_match_within_time_bound(self) -> None:
        key = "a" * 1023 + "X"
        value = "a" * 1023 + "Y"
        assert _redact_api_key(value, key) == value
        assert _redact_api_key(key, key) == "[redacted]"
        long_value = "a" * 2048
        start = perf_counter()
        for _ in range(5):
            assert _redact_api_key(long_value, key) == long_value
        assert perf_counter() - start < 2.0

    def test_redact_oversized_detail_without_partial_secret(self) -> None:
        key = "secret-key"
        assert _redact_api_key("a" * 2048 + key, key) == "[error detail omitted]"

    def test_redact_preserves_literal_case(self) -> None:
        assert _redact_api_key("ab AB %61b", "Ab") == "ab AB %61b"


# ---------------------------------------------------------------------------
# 6. Record usage
# ---------------------------------------------------------------------------


class TestRecordUsage:
    async def test_record_usage_without_or_failing_callback_is_safe(self) -> None:
        """record_usage is a no-op with no callback and swallows callback exceptions."""
        pi_sidecar_client._usage_recorder = None
        result = AIResult(success=True, text="hello")
        # Should not raise
        await result.record_usage(request_id="j1", call_type="test")

        failing = AsyncMock(side_effect=RuntimeError("db down"))
        pi_sidecar_client._usage_recorder = failing
        try:
            await result.record_usage(request_id="j1", call_type="test")
            failing.assert_awaited_once()
        finally:
            pi_sidecar_client._usage_recorder = None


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
@pytest.mark.parametrize("prompt_replayed", [None, False], ids=["replayed_absent", "replayed_false"])
async def test_stream_prompt_parses_sse_frames(prompt_replayed: bool | None) -> None:
    """Split chunks, keepalives, multi-line data, a malformed frame and CRLF.

    Normal or in-flight coalesced turns (replayed absent/False) stream live
    SSE frames unchanged, with no replayed flag on the terminal frame.
    """
    transport = _SseTransport(STREAM_FRAMES, hang=False, prompt_hangs=False, prompt_replayed=prompt_replayed)
    events = [event async for event in _stream_client(transport).stream_prompt("s1", "hello", request_id="req-1")]
    assert [event["type"] for event in events] == ["session", "text_delta", "turn_start", "turn_end"]
    assert events[1]["delta"] == "hé"
    assert events[3]["text"] == "hi"
    assert "replayed" not in events[3]


@pytest.mark.asyncio
async def test_stream_prompt_close_closes_feed_and_cancels_pending_prompt() -> None:
    """Closing mid-turn closes the SSE response and cancels the in-flight prompt request."""
    transport = await _closed_mid_turn()
    assert transport.stream.closed
    assert transport.prompt_cancelled


@pytest.mark.asyncio
async def test_stream_prompt_yields_error_frame_and_stops() -> None:
    """A turn that failed reports itself through its terminal `error` frame, and
    nothing after that frame is yielded."""
    transport = _SseTransport(
        [
            STREAM_FRAMES[0],
            b'data: {"type":"error","turnId":1,"message":"boom"}\n\n',
            STREAM_FRAMES[3],
        ],
        hang=False,
        prompt_hangs=False,
        prompt_error="boom",
    )
    events = [event async for event in _stream_client(transport).stream_prompt("s1", "hello")]
    assert [event["type"] for event in events] == ["session", "error"]
    assert events[1]["message"] == "boom"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("frames", "prompt_error", "delay", "match"),
    [
        ([STREAM_FRAMES[0]], None, 0.0, "ended before turn_end/error$"),
        ([STREAM_FRAMES[0]], "boom", 0.0, "ended before turn_end/error: boom"),
        (
            [STREAM_FRAMES[0], b'data: {"type":"text_delta","turnId":1,"delta":"hi"}\n\n'],
            "upstream dropped",
            0.02,
            "ended before turn_end/error: upstream dropped",
        ),
    ],
    ids=["plain-eof", "failed-prompt", "after-prompt-accepted"],
)
async def test_stream_prompt_raises_when_feed_ends_without_terminal(
    frames: list[bytes], prompt_error: str | None, delay: float, match: str
) -> None:
    """A feed that closes with no terminal frame must raise, not report success;
    when the prompt itself failed, its error detail is included (#1165)."""
    transport = _SseTransport(frames, hang=False, prompt_hangs=False, prompt_error=prompt_error, frame_delay=delay)
    with pytest.raises(RuntimeError, match=match):
        [event async for event in _stream_client(transport).stream_prompt("s1", "hello")]


@pytest.mark.asyncio
async def test_stream_prompt_raises_when_prompt_rejected() -> None:
    """A rejected prompt is authoritative: another client's turn is never yielded,
    neither while it streams nor when its turn_end arrives before our verdict."""
    transport = _SseTransport(STREAM_FRAMES, hang=False, prompt_hangs=False, prompt_status=409, frame_delay=0.05)
    yielded: list[dict] = []
    with pytest.raises(RuntimeError, match="busy"):
        async for event in _stream_client(transport).stream_prompt("s1", "hello"):
            yielded.append(event)
    assert yielded == []
    assert transport.stream.closed  # the foreign turn's feed was dropped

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
async def test_stream_prompt_delayed_replay_after_feed_eof() -> None:
    """When SSE feed hits EOF while the prompt verdict is still gated: a replayed
    prompt yields the delayed cached turn_end; a non-replayed prompt raises."""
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

    # The same EOF timing with a non-replayed pending prompt must raise instead.
    gate2 = asyncio.Event()
    transport2 = _SseTransport(
        [STREAM_FRAMES[0]],
        hang=False,
        prompt_hangs=False,
        prompt_gate=gate2,
        prompt_replayed=False,
    )
    stream2 = _stream_client(transport2).stream_prompt("s1", "hello", request_id="req-eof-miss")
    assert (await anext(stream2))["type"] == "session"
    pending2 = asyncio.ensure_future(anext(stream2))
    await asyncio.sleep(0.05)
    assert not pending2.done()
    gate2.set()
    with pytest.raises(RuntimeError, match="ended before turn_end/error"):
        await asyncio.wait_for(pending2, timeout=1.0)
    assert transport2.stream.closed


def _thinking_loopback_server() -> AbstractContextManager[tuple[str, list[dict[str, Any]]]]:
    """Local HTTP server handling POST /sessions, POST /sessions/:id/prompt, and DELETE /sessions/:id."""

    def route(method: str, path: str, body: dict | None) -> tuple[int, object] | None:
        if method == "POST" and path == "/sessions":
            assert body is not None
            return 201, {"session_id": "sess-loopback", "thinking_level": body.get("thinking_level", "off")}
        if method == "POST":
            return 200, {"text": "done", "usage": {}, "stop_reason": "stop"}
        if method == "DELETE":
            return 200, {"deleted": True, "existed": True}
        return None

    return _loopback_server(route)


class TestThinkingLevel:
    """Focused tests for thinking_level validation & forwarding (#1715)."""

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("level", "expected"),
        [("high", "high"), (None, None), ("medium", "medium")],
        ids=["forwarded", "omitted", "forwarded-once"],
    )
    async def test_call_ai_forwards_thinking_level_over_http(self, level: str | None, expected: str | None) -> None:
        once = expected == "medium"  # exercise both call_ai and call_ai_once forwarding
        fn = call_ai_once if once else call_ai
        with _thinking_loopback_server() as (url, received):
            async with SidecarClient(base_url=url) as client:
                with patch("pi_sidecar_client.get_sidecar_client", return_value=client):
                    result = await fn(
                        "analyze" if not once else "summarize",
                        ai_provider="gemini",
                        ai_model="gemini-2.5-pro",
                        thinking_level=level,
                    )
        assert result.success is True
        assert result.session_id == (None if once else "sess-loopback")
        assert received[0]["path"] == "/sessions"
        if expected is None:
            assert "thinking_level" not in received[0]["body"]
        else:
            assert received[0]["body"]["thinking_level"] == expected
        assert received[1]["path"] == "/sessions/sess-loopback/prompt"
        if once:
            assert [r["method"] for r in received] == ["POST", "POST", "DELETE"]
            assert received[2]["path"] == "/sessions/sess-loopback"
