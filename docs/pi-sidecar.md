# Pi Sidecar HTTP API

`@myk-org/pi-sidecar` wraps the Pi SDK in a small HTTP service. Your app sends prompts over HTTP; the sidecar creates a Pi session, streams the turn, and returns the result. A Python client (`pi-sidecar-client`) and a Node client are both published from the same package, so both sides always agree on the wire format.

Use it when you want model calls from a non-Pi process — a backend service, a script, or a bot — with Pi's session handling, project context, and tool execution, without embedding the whole TUI agent.

## Prerequisites

| Requirement | Value | Source |
| :--- | :--- | :--- |
| Node.js | `>=22.19.0` | `packages/pi-sidecar/package.json` `engines.node` |
| `@earendil-works/pi-coding-agent` | `>=1.11.0` | `MIN_PI_VERSION` in `packages/pi-sidecar/src/pi-version.ts` |
| `@earendil-works/pi-ai` | `>=1.11.0` | peer dependency in `packages/pi-sidecar/package.json` |
| Python (client only) | `>=3.10` | `requires-python` in `packages/pi-sidecar/pyproject.toml` |

The sidecar enforces the Pi SDK floor at startup and **exits** if the installed `@earendil-works/pi-coding-agent` is older than `1.11.0` or cannot be resolved. The floor moved up because the sidecar and the orchestrator now use APIs added through 1.11.0. A stale global `pi` on `PATH` only produces a warning, but subagent calls spawn that binary and may still fail.

## Getting Started

### 1. Install

The npm package and the Python client share one version number and are released together. Bump both, and use a range rather than an exact pin so upstream fixes can reach you.

```bash
npm install @myk-org/pi-sidecar
# or: pip install pi-sidecar-client
```

CLIs after install: `pi-sidecar` (server) and `pi-sidecar-start` (dev start script).

### 2. Start the sidecar

**Production-style (default port 9100):**

```bash
npx pi-sidecar
# or: node dist/server.js
```

**Local dev helper (default port 9201):**

```bash
npx pi-sidecar-start
# foreground: npx pi-sidecar-start --foreground
# stop:       npx pi-sidecar-start --stop
```

| Variable | Default (`pi-sidecar`) | Default (`pi-sidecar-start`) | Effect |
| :--- | :--- | :--- | :--- |
| `SIDECAR_PORT` | `9100` | `9201` | Listen port |
| `SIDECAR_HOST` | `127.0.0.1` | `127.0.0.1` | Bind address (`DEV_MODE=true` → `0.0.0.0` if host unset) |
| `SIDECAR_URL` | — | — | Client base URL (Python default `http://127.0.0.1:9100`) |
| `PI_SIDECAR_LOG_LEVEL` | `info` | `info` | Server / client log level. Case-insensitive (`info` and `INFO` both work); an unrecognised value is reported on stderr and falls back to `info` rather than breaking the client import. |
| `PI_BACKUP_MODEL_FAILOVER_ENABLED` | `false` | `false` | Opt-in pre-stream backup-model failover (`true`/`1`/`yes`/`on`). Strictly off by default. |
| `PI_BACKUP_MODELS` | `""` | `""` | Comma-separated or JSON array of ordered `provider/model-id` backup models tried when `PI_BACKUP_MODEL_FAILOVER_ENABLED` is enabled. |
| `PI_BACKUP_MODEL_FAILOVER_COOLDOWN_MINUTES` | `10` | `10` | Minutes on a backup model before auto-returning to the original primary model on the next turn (`0` = sticky, `1`–`1440`). |

> **Tip:** Point the client at the port you actually started. Dev script uses **9201**; the Node server and Python client default to **9100**.

```bash
export SIDECAR_URL=http://127.0.0.1:9201   # when using pi-sidecar-start
```

### 3. Wait until healthy

```bash
curl -s http://127.0.0.1:9100/health
```

| `status` | Meaning |
| :--- | :--- |
| `ok` | Ready (model discovery finished) |
| `starting` | Discovery still running (HTTP 503) |
| `degraded` | Discovery failed; sessions may still work for already-known models |

```python
from pi_sidecar_client import check_sidecar_available

ok, msg = await check_sidecar_available()
print(ok, msg)
```

### 4. Discover models

```python
from pi_sidecar_client import list_models

all_models = await list_models()
gemini = await list_models(provider="gemini")
```

Friendly Python provider aliases map to sidecar ids:

| Client alias | Sidecar provider |
| :--- | :--- |
| `gemini` | `google` |
| `claude` | `google-vertex-claude` |

Refresh after changing agents or auth:

```bash
curl -X POST http://127.0.0.1:9100/models/refresh
```

Diagnose a single provider:

```python
from pi_sidecar_client import get_sidecar_client

client = get_sidecar_client()
status = await client.get_model_provider_status("google")
print(status["registered"], status["modelCount"])
```

List registered providers even when they expose no models or credentials yet:

```python
providers = await get_sidecar_client().get_providers()
```

> **Note:** On non-loopback binds, auth fields on provider status are redacted. Prefer `127.0.0.1` for local diagnostics. For Vertex auth setup, see [Google Vertex Claude Provider](vertex-claude-provider.html).

### 5. Run a session

**Single-shot (auto cleanup):** use `call_ai_once` as in the Quick Example.

**Multi-turn:**

```python
from pi_sidecar_client import call_ai, get_sidecar_client

result = await call_ai(
    "I'm building a REST API in Python. What framework should I use?",
    ai_provider="gemini",
    ai_model="gemini-2.5-flash",
    system_prompt="You are a senior Python developer. Be concise.",
)
session_id = result.session_id

result = await call_ai(
    "Show me a minimal example with that framework.",
    ai_provider="gemini",
    ai_model="gemini-2.5-flash",
    session_id=session_id,
)

await get_sidecar_client().delete_session(session_id)
```

Session lifecycle:

1. Create session (`POST /sessions`) with provider, model, system prompt, cwd.
2. Prompt (`POST /sessions/:id/prompt`) — one in-flight prompt per session.
3. Optional abort (`POST /sessions/:id/abort`).
4. Delete (`DELETE /sessions/:id`) when finished.

Default built-in tools when you omit `tools`: `read`, `grep`, `find`, `ls`, `bash`.

`cwd` loads project resources from `{cwd}/.pi/` and `AGENTS.md`. Optional `agent_dir` points at a global agent directory (e.g. `~/.pi/agent`); it is rejected on non-loopback binds unless `DEV_MODE=true` (then ignored).

## Advanced Usage

### HTTP API surface

| Method | Path | Effect |
| :--- | :--- | :--- |
| `GET` | `/health` | Readiness (`ok` / `starting` / `degraded`) |
| `GET` | `/providers` | Registered providers, even with no models or credentials |
| `GET` | `/models` | List discovered models (`{ id, name, provider, reasoning }`) |
| `POST` | `/models/refresh` | Re-run discovery |
| `POST` | `/models/for-api-key` | Discover models for a caller-supplied `api_key` (each entry includes `reasoning: boolean`) |
| `GET` | `/models/:provider/status` | Registration, model count, auth (redacted off-loopback) |
| `POST` | `/sessions` | Create session (accepts optional `thinking_level`) → `{ session_id, thinking_level }` |
| `POST` | `/sessions/:id/prompt` | Send `{ "message": "...", "request_id"?: "..." }` |
| `POST` | `/sessions/:id/abort` | Cancel in-flight prompt |
| `DELETE` | `/sessions/:id` | Destroy session |

Body size limit: 1 MiB. Concurrent prompts on the same session return `409` unless they share the active `request_id` and `message`.

### Configurable thinking level (`thinking_level`)

Pass an optional `thinking_level` in the `POST /sessions` body to enable reasoning/thinking for a session. Allowed values (`THINKING_LEVELS`): `"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`.

- **Default:** Requests `"off"` when omitted. Models that allow `"off"` return `"off"`; always-on reasoning models whose `thinkingLevelMap` disallows `"off"` (for example `off: null`) clamp upward to their lowest supported level.
- **Validation:** Non-string or unknown values return HTTP `400`.
- **Clamping:** Valid levels are clamped cleanly to what the selected model supports (never `400` on a non-reasoning model): non-reasoning models always clamp to `"off"`; reasoning models try the lowest supported level above the requested level first, then fall back to the highest supported level below it (matching Pi SDK `clampThinkingLevel`).
- **Response:** `POST /sessions` returns HTTP `201` with `{ "session_id": "...", "thinking_level": "<effective>" }` reporting the clamped effective level.
- **Model metadata:** `GET /models` and `POST /models/for-api-key` include `reasoning: boolean` on every model entry so UIs can hide or disable thinking controls for non-reasoning models.

In Python, `THINKING_LEVELS` is exported from `pi_sidecar_client`, and `thinking_level: str | None = None` is accepted by `SidecarClient.create_session()`, `call_ai()`, and `call_ai_once()`. When `None`, `thinking_level` is omitted from the request body for backward compatibility with older sidecars. Invalid values raise `ValueError` in `create_session()` and return an error `AIResult` in `call_ai()` / `call_ai_once()` (supplying `thinking_level` with an existing `session_id` in `call_ai()` also returns an error `AIResult`).

```python
from pi_sidecar_client import THINKING_LEVELS, call_ai_once

result = await call_ai_once(
    "Analyze this failure trace.",
    ai_provider="gemini",
    ai_model="gemini-2.5-pro",
    thinking_level="high",
)
```

### Idempotent prompts (`request_id`)

Pass an optional `request_id` in the `POST /sessions/:id/prompt` body to make retries safe across network drops or timeouts. Omitting `request_id` leaves prompt behavior unchanged.

When present, `request_id` must be a non-empty, non-whitespace string of at most 256 characters. Any other value returns HTTP `400`.

Each session keeps a bounded LRU cache capped at 64 `request_id` entries and a 2 MiB per-session byte budget (`message` + cached response text). The cache evicts older completed entries in LRU order as needed to stay within both limits. A single entry whose combined `message` and response text exceed 2 MiB still coalesces while in-flight, is not retained after completion, and logs `PROMPT_DEDUP_OVERSIZED`. Deleting the session, stale-session cleanup, or shutting down the sidecar clears the cache.

- **In-flight match.** Same `request_id` and same `message` coalesces onto the active turn and returns its response instead of `409 Session is busy`.
- **Completed match.** Same `request_id` and same `message` returns the cached response immediately without calling the model again. Completed replays include `"replayed": true` in the JSON body and the `X-Request-Id-Replayed: true` HTTP header; both are omitted on initial turns and in-flight coalescing.
- **Mismatched `message`.** Reusing an in-flight or completed `request_id` with a different `message` returns `409 Conflict` instead of returning a response for the wrong prompt.
- **Failed or aborted turn.** Failed turns (non-200 HTTP errors, or HTTP 200 responses with `error` or `stop_reason: "error"`) and aborted turns (`POST /sessions/:id/abort` or `stop_reason: "aborted"`) evict the entry from the cache so callers can retry with the same `request_id`.

In Python, pass `request_id` to `client.prompt()` or `client.stream_prompt()`. Both omit `request_id` from the request JSON when it is `None`. Completed cache replays are exposed as `result.replayed` on `client.prompt()`.

```python
result = await client.prompt(session_id, "Summarize the diff.", request_id="req-123")

async for event in client.stream_prompt(session_id, "Summarize the diff.", request_id="req-123"):
    ...
```

`stream_prompt()` forwards `request_id`. In-flight retries coalesce onto the live SSE stream. For completed replays (`replayed=True`), `stream_prompt()` closes the SSE feed immediately and yields a synthesized `turn_end` event (`{"type": "turn_end", "turnId": None, "text": ..., "aborted": False, "replayed": True}`) instead of hanging on keepalives or reading another turn's frames.

### Custom HTTP-backed tools

Pass `custom_tools` when creating a session. Entries with an `http` block are executed as outbound HTTP; `{param}` placeholders interpolate from tool args.

```python
result = await call_ai_once(
    "Look up user 42",
    ai_provider="gemini",
    ai_model="gemini-2.5-flash",
    custom_tools=[
        {
            "name": "fetch_data",
            "description": "Fetch user data by ID",
            "parameters": {
                "type": "object",
                "properties": {"userId": {"type": "string"}},
            },
            "http": {
                "method": "GET",
                "url": "https://api.example.com/users/{userId}",
            },
        }
    ],
)
```

| `http` field | Type | Default | Effect |
| :--- | :--- | :--- | :--- |
| `method` | `GET` \| `POST` \| `PUT` \| `DELETE` \| `PATCH` | (required) | HTTP method |
| `url` | string | (required) | URL template with `{params}`. Values are URL-encoded; `.` and `..` as a path part are refused |
| `headers` | object | — | Header templates |
| `query_params` / `queryParams` | object | — | Query templates |
| `body_template` / `bodyTemplate` | object \| string | — | Body template |
| `timeout_ms` / `timeoutMs` | number | `30000` | Request timeout |

Restrict the built-in tool allowlist with `tools=["read", "grep"]` (or `[]` for none).

### Custom providers and settings (agent dir)

By default the sidecar's internal runtime keeps its catalog in the ephemeral,
non-configurable scratch dir `/tmp/pi-sidecar-agent`. Deployments that need to
register custom pi providers or supply pi settings point the sidecar at a
persistent **agent dir** instead:

```bash
# Environment variable (honored by npx pi-sidecar / pi-sidecar-start / node dist/server.js)
export PI_SIDECAR_AGENT_DIR=/etc/pi-sidecar/agent
npx pi-sidecar
```

```ts
// Or programmatically
import { startSidecar } from "@myk-org/pi-sidecar";
startSidecar({ agentDir: "/etc/pi-sidecar/agent" });
```

Precedence: explicit `agentDir` option → `PI_SIDECAR_AGENT_DIR` (trimmed,
non-empty) → `/tmp/pi-sidecar-agent`. The default folder is used only when it
belongs to the sidecar's user (or root) and nobody else may write to it;
otherwise the sidecar logs a warning and uses a private folder that it removes on
exit. Where owners cannot be checked (Windows), an existing default folder is not
used: set one explicitly. Resolution is logged at startup. Use an absolute path — a relative path resolves against the
sidecar process's cwd, which differs between the CLI entry and embedded
`startSidecar()` callers.

Files honored from the configured dir (read once at process start — restart the
sidecar after changing them):

| File | Effect |
|------|--------|
| `models.json` | Custom pi providers registered on the shared runtime — listed by `GET /models` and `GET /providers`, usable in `POST /sessions`; providers flagged `trustKeyScopedListing` also serve `POST /models/for-api-key` |
| `auth.json` | Provider credentials for the shared runtime (same format as interactive pi's `auth.json`) |
| `settings.json` | Seeded into the in-memory settings store for the internal runtime and every session (e.g. `defaultProvider`) |

A `models.json` `apiKey` may reference an environment variable (e.g.
`"$ACME_API_KEY"`) — the variable must exist in the **sidecar process's**
environment (pass it through in Docker with `-e` / `Env:`). Worked example —
an Acme OpenAI-compatible gateway at `/etc/pi-sidecar/agent/models.json`:

```json
{
  "providers": {
    "acme": {
      "baseUrl": "https://acme.example.com/v1",
      "api": "openai-completions",
      "apiKey": "$ACME_API_KEY",
      "models": [
        { "id": "acme/gpt-4o", "name": "GPT-4o via Acme" }
      ]
    }
  }
}
```

```bash
export PI_SIDECAR_AGENT_DIR=/etc/pi-sidecar/agent
export ACME_API_KEY=<your-key>
npx pi-sidecar
# GET /models now lists acme/gpt-4o (provider "acme");
# POST /sessions accepts {"provider": "acme", "model": "acme/gpt-4o", ...}
```

Notes:

- The per-request `agent_dir` field on `POST /sessions` still overrides only the
  session's resource loading (skills/prompts/agents) — it never reconfigures
  the shared runtime.
- There is no REST API change: `/health`, `/models`, `/providers`, and
  `/sessions` keep their semantics; the configured dir only changes what the
  runtime is seeded with at startup.
- Settings seeded from `settings.json` never re-enable compaction — sidecar
  sessions are short-lived and always run with compaction disabled.
- Invalid `models.json` syntax or schema values (such as a string
  `contextWindow`) are logged as `INTERNAL_RUNTIME_DIAGNOSTIC` warnings at
  startup (and logged via `internal-runtime-diagnostics` on
  `POST /models/refresh`) and retained on runtime diagnostics (updated or
  cleared on subsequent `POST /models/refresh`), while the sidecar continues
  serving built-in providers.
- Starting in Pi 1.6.1, `models.json` model entries using `google-generative-ai`
  or `google-vertex` support `compat.supportsStrictMode` as `true` or `false`.
  Set `"compat": { "supportsStrictMode": true }` on custom-ID, non-versioned, or
  gateway-prefixed Gemini 3+ and Gemini 4 model IDs, such as
  `vendor-gemini-4-argon`, so strict tool calling stays enabled when built-in ID
  matching does not recognize the model name.

### Key-scoped listing for custom providers (`trustKeyScopedListing`)

By default `POST /models/for-api-key` refuses to send a request-scoped (user)
key to any host that is not a provider-owned canonical builtin endpoint or a
literal loopback address, so custom gateways return
`{"models": [], "modelListingSupported": false}`. An admin can opt a single
custom provider into key-scoped model listing by flagging it in the agent
dir's `models.json` (read once at startup — restart the sidecar to apply):

```json
{
  "providers": {
    "acme": {
      "baseUrl": "https://acme.example.com/v1",
      "api": "openai-completions",
      "apiKey": "$ACME_API_KEY",
      "trustKeyScopedListing": true,
      "models": [
        { "id": "acme/gpt-4o", "name": "GPT-4o via Acme" }
      ]
    }
  }
}
```

A flagged provider's listing request goes to exactly its configured `baseUrl`
— the same host the manifest's server credential (`apiKey`) already goes to.
The flag is honored **only** from this admin-controlled manifest; request- or
session-level input can never set it, and unflagged providers keep the default
refusal. URL hygiene is still enforced (no userinfo, query, or hash; only
`http:`/`https:`), and the provider must declare at least one model with all
models sharing the provider `baseUrl` (the existing uniformity check). The
extra field is ignored by pi's provider registration, so it does not affect
`GET /models` or `POST /sessions`.

For a flagged provider whose native listing succeeds, `POST
/models/for-api-key` returns the **union** of the live gateway listing and the
provider's manifest-configured `models[]` (snapshot at startup, same file
read as the flag). Real case: an Acme gateway lists 15 models via
`/v1/models` but not the manually configured `rits/zai-org/glm-5-3` — the
response contains both. Manifest-only models are appended after the live
entries in the same response shape (`provider`/`id`/`name`/`source`, plus
`capabilities.inputTokenLimit`/`capabilities.outputTokenLimit` when configured —
the models.json `contextWindow`/`maxTokens` mapped onto the same schema live
entries use). On an
id collision the manifest entry wins — the admin explicitly configured it —
replacing the live entry's name and metadata at the live position. The union
applies only to that provider's own listing; one provider's manifest models
never appear in another's response. When the native listing fails or is
refused (`modelListingSupported: false`), no union is applied.

Every entry carries a `source` provenance discriminator so consumers can
distinguish verified from admin-declared models: `"listing"` means the
gateway listed the id for this key — the id is verified for the credential
(this includes manifest-wins collision entries: the gateway did list the id,
and the manifest only supplied the name and token limits). `"manifest"`
means the entry is admin-declared in `models.json` only and was **not**
verified for this key — a user with a model-restricted key may not be able to
use it, so consumers must not treat it as accessible until access is confirmed
with that key.

A key-listed model used in `POST /sessions` with an `api_key` needs token
limits: when the live listing omits them, the sidecar falls back to the
manifest-declared `contextWindow`/`maxTokens` for that id, and otherwise
rejects the session with a 400 naming the models.json remedy — limits are
never fabricated for an unknown model.

### Backup-model failover (opt-in, default off)

Pre-stream backup-model failover is strictly disabled by default (`backup_model_failover_enabled: false`). When enabled in `~/.pi/pi-config-settings.json`, `<agentDir>/settings.json`, or via `PI_BACKUP_MODEL_FAILOVER_ENABLED=true` and `PI_BACKUP_MODELS="provider/model-a,provider/model-b"` (startup snapshot in `PiProviderRuntime`), a transient pre-stream provider error (HTTP 408/429/5xx, rate limit, quota/overload, or connection failure occurring before any assistant output or tool call starts) switches the session to the first eligible backup candidate, clamps thinking level, omits failed-attempt message entries, and retries the turn once per candidate.

Safety guarantees:
- Never retries mid-stream (once any `text_delta`, `thinking_delta`, `toolcall_*`, or tool execution started).
- Never fails over on genuine context-window overflow (preserves `context_overflow: true`).
- Filters out unavailable models, `HEADLESS_EXCLUDED_PROVIDERS` (interactive OAuth-only providers), text-only models when context contains images, and candidates whose `contextWindow` cannot hold the estimated context strictly below 90%.
- Server-credential sessions fail closed unless `POST /sessions` supplies an explicit per-session `backup_models` allowlist (intersected with deployment `backup_models`) so multi-tenant callers never bypass model grants.
- Sessions created with a per-session `api_key` only consider same-provider backup models so tenant credentials never fall back to server ambient credentials on another provider.
- When failover switches models, the `PromptResult` includes `provider` and `model` for accurate usage attribution.
- After `backup_model_failover_cooldown_minutes` (default `10`, `0` = sticky), the next prompt automatically probes context fit/availability on the original primary model and returns to it cleanly (re-entering cooldown if the primary is still unavailable or fails again).

### Watchdog (companion process)

```bash
export SIDECAR_WATCHDOG_URL=http://127.0.0.1:8000/health
npx pi-sidecar
```

When set, the sidecar polls that URL and shuts itself down after consecutive failures (default: 60s grace, 30s interval, 10s timeout, 6 failures).

### Docker / process coupling

Start the sidecar, wait for `/health`, then start your app and trap cleanup — see the package `entrypoint.example.sh` pattern (`SIDECAR_PORT` default `9100`).

### Using vs extending

| Goal | What you do |
| :--- | :--- |
| **Use** | Run `pi-sidecar`, call `call_ai_once` / `SidecarClient`, pass `custom_tools` / `tools` |
| **Extend** | Call `startSidecar({ port, host, watchdogUrl, watchdogOptions })` from Node, or override extension paths with `SIDECAR_VERTEX_EXTENSION_PATH` and `SIDECAR_SUBAGENT_EXTENSION_PATH` |

Startup lifecycle:

1. Assert Pi SDK version ≥ 1.11.0 (`MIN_PI_VERSION`).
2. Listen on host/port.
3. Optionally start watchdog.
4. Async model discovery — `/health` is `starting` until ready.
5. Serve session/prompt routes; idle sessions cleaned after 1 hour.

### Parallel calls and usage hooks

```python
from pi_sidecar_client import run_parallel_with_limit, set_usage_recorder

set_usage_recorder(my_recorder)  # sync or async; kwargs: request_id, result, call_type, ...
results = await run_parallel_with_limit(tasks, max_concurrency=5)
```

`ai_call_timeout` on `call_ai` / `call_ai_once` is in **minutes** (converted to HTTP timeout seconds).

## Troubleshooting

| Problem | Fix |
| :--- | :--- |
| Client connection errors | Align `SIDECAR_URL` with the server port (`9100` vs `9201`). |
| `/health` stuck on `starting` / 503 | Wait for discovery; check logs (`PI_SIDECAR_LOG_LEVEL=debug`). |
| Empty model list | Auth providers; `POST /models/refresh`; check `GET /models/:provider/status`. |
| Custom `models.json` provider missing | Check startup logs for `INTERNAL_RUNTIME_DIAGNOSTIC` (`models.json error:`) warnings or `POST /models/refresh` logs for `[internal-runtime-diagnostics]` warnings (for example, schema type errors like a string `contextWindow`). |
| Session create rejects model | Use an id from `GET /models`; interactive OAuth-only providers are blocked in this headless service. |
| `409` / session busy or `request_id` mismatch | Wait for the current prompt, `POST .../abort`, or retry the same `message` with the same `request_id`. Use a new `request_id` for a different `message`. |
| `agent_dir` rejected | Bind on loopback, or use `DEV_MODE=true` (value discarded). |
| Pi version error at startup | Upgrade `@earendil-works/pi-coding-agent` (and `pi-ai`) to ≥ 1.11.0. |

> **Warning:** Default bind is loopback-only. Binding to `0.0.0.0` exposes an unauthenticated AI API on the network — use only behind a trusted boundary.

## Related Pages

- [Google Vertex Claude Provider](vertex-claude-provider.html)
- [Configuration & Settings](configuration.html)
- [Daemon & Websocket Networking](daemon-and-websockets.html)
