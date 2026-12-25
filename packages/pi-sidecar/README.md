# pi-sidecar

A standalone HTTP service that wraps the
[Pi coding agent SDK](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)
(requires `@earendil-works/pi-coding-agent` ≥ 1.11.0), exposing AI sessions over a
simple JSON API. Ships with a Python client for easy integration.

📖 **[Full Documentation](https://myk-org.github.io/pi-config/)**

## Features

- **Session management** — create, prompt, abort, and delete AI sessions over REST; optionally supply a provider-agnostic, session-scoped API key
- **Model discovery** — discover models from built-in, Vertex AI, and custom providers.
  See [key-scoped model discovery](#key-scoped-model-discovery) for user keys.
- **Provider discovery** — `GET /providers` lists every provider registered in
  the initialized runtime, including built-ins and extensions, even without
  discoverable models or ambient credentials. The JSON response is
  `{ "providers": [{ "provider": string, "supportsSessionApiKey": boolean }] }`.
  `provider`
  is the exact ID; `supportsSessionApiKey` says whether `POST /sessions` accepts
  `api_key`, not whether the server has credentials. No credentials or auth
  diagnostics are returned. Python: `await SidecarClient.get_providers()`
  returns a typed list of these records. Use discovery to enumerate providers,
  `GET /models` for available models, and `GET /models/:provider/status` for
  details about a known provider.
- **Provider diagnostics** — `GET /models/:provider/status` reports registration,
  model count, auth status, and `supportsSessionApiKey` (a boolean indicating
  whether `POST /sessions` accepts `api_key` for that provider, regardless of
  server credentials; false for unknown, headless-excluded, and ambient-auth
  providers). Python: `SidecarClient.get_model_provider_status()`.
  Full auth detail on
  loopback; on non-loopback binds (`SIDECAR_HOST` / `DEV_MODE`)
  `authStatus`/`authCheck` are redacted to `{ configured }` / `{ type }`;
  `supportsSessionApiKey` remains public on both binds and in 404 responses
- **Custom tools** — plug in domain-specific tools at session creation via `custom_tools`
- **HTTP-backed tools** — custom tools with `http` config get automatic request execution with parameter interpolation and security hardening
- **Subagent delegation** — delegate tasks to specialized agents via the `subagent` tool (loaded as a Pi SDK extension)
- **Watchdog** — opt-in health-check poller for companion backend liveness
- **Session transcripts** — opt-in JSONL recording of every turn (including
  full tool-call loops) for offline analysis; see
  [session transcripts](#session-transcripts)
- **Event streams** — `GET /sessions/:id/events` pushes a session's turns as
  server-sent events, so a UI can render text as it is generated; see
  [event streams](#event-streams-sse)
- **Localhost-only** — binds to `127.0.0.1` by default; no auth needed behind the network boundary

## Packages

| Package | Language | Install |
| --- | --- | --- |
| `@myk-org/pi-sidecar` | TypeScript | `npm install @myk-org/pi-sidecar` |
| `pi-sidecar-client` | Python ≥ 3.10 | `uv pip install pi-sidecar-client` |

The npm tarball is the Node server only. Python wheels/sdists publish to PyPI — they must not ship
inside `@myk-org/pi-sidecar` even though `uv build` writes them to the same `dist/` as `tsc`.

## Quick Start

```python
from pi_sidecar_client import call_ai_once

result = await call_ai_once(
    "Summarize this log file",
    ai_provider="gemini",
    ai_model="gemini-2.5-flash",
    system_prompt="You are a log analyst.",
)
print(result.text)
```

To override the server's stored/environment API key for one session, pass
`api_key=user_api_key` to `SidecarClient.create_session`, `call_ai`, or
`call_ai_once`. The wire field is `api_key` in `POST /sessions` (a non-empty
string of at most 1,024 characters); the response is `{ "session_id": "...", "thinking_level": "..." }`. The key applies only
to the selected provider and that session, takes precedence over server
credentials, and is held in memory until the session is deleted or expires.
Omitting it preserves server credential fallback. Providers without Pi API-key
auth capability reject it with HTTP 400; OAuth, Vertex/ADC and CLI login state
are not configured by this field. Keys are not saved in session files, returned
in API responses, or passed to nested agents. Treat sidecar access as privileged:
its default loopback bind is not an authentication boundary against local users.

### Thinking level (`thinking_level`)

Pass `thinking_level` on `POST /sessions` (or `thinking_level=...` to
`SidecarClient.create_session`, `call_ai`, or `call_ai_once`) to configure
reasoning depth per session. Supported values (`THINKING_LEVELS` exported from
both `@myk-org/pi-sidecar` and `pi_sidecar_client`):
`"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`.

- Omitting `thinking_level` requests `"off"` (and the Python client omits the
  field from JSON when `None` for compatibility with older sidecars); always-on
  reasoning models whose `thinkingLevelMap` disallows `"off"` clamp upward to
  their lowest supported level.
- Non-string or unknown values return HTTP `400` on `POST /sessions` (and raise
  `ValueError` in `create_session()` or return an error `AIResult` in
  `call_ai()` / `call_ai_once()`; passing `thinking_level` with an existing
  `session_id` in `call_ai()` also returns an error `AIResult`).
- Valid levels are clamped to model capabilities without returning `400`:
  non-reasoning models always clamp to `"off"`; on reasoning models, unsupported
  levels clamp upward to the lowest supported level above the request first,
  then fall back to the highest supported level below it. `POST /sessions`
  returns the effective clamped level in
  `{ "session_id": "...", "thinking_level": "..." }`.
- Every model returned by `GET /models` and `POST /models/for-api-key` includes
  `reasoning: boolean` so UIs can disable or hide thinking controls for
  non-reasoning models.

```bash
# Start the sidecar
npm run build && node dist/server.js  # listens on 127.0.0.1:9100

# Or, for local development (background by default; default port 9201 — override with SIDECAR_PORT; see --help):
scripts/start-sidecar.sh
```

See the [Consumer Integration Guide](CONSUMER-GUIDE.md) for Docker, Python client, and deployment best practices.
See the [full documentation](https://myk-org.github.io/pi-config/) for everything else.

## Key-scoped model discovery

`GET /models` uses the server's credentials. Static `getModels` metadata
cannot verify what a supplied key can access. For providers with
`supportsSessionApiKey: true` in `GET /providers`, query with the key instead:

```bash
curl -s -X POST http://127.0.0.1:9100/models/for-api-key \
  -H 'Content-Type: application/json' \
  -d '{"provider":"openai","api_key":"<your-key>"}'
# Returns: {"models": [...], "modelListingSupported": true}
```

The response is `{ "models": [...], "modelListingSupported": boolean }`.
A provider with native key-scoped listing returns `modelListingSupported: true`;
`models: []` then means the listing returned no models. A provider without
native key-scoped listing returns `{ "models": [], "modelListingSupported": false }`.
In that case, ask the user to enter a model ID. A canonical builtin always
supports key-scoped listing on its own host, even when its catalog mixes APIs
(OpenRouter fronts Anthropic models alongside OpenAI ones); a models.json
`baseUrl` override or a custom gateway is still refused, so a request-supplied
endpoint never receives the credential — unless the admin flagged that custom
provider `trustKeyScopedListing` in the agent-dir `models.json` (see
[Custom providers and settings (agent dir)](#custom-providers-and-settings-agent-dir)) —
and for such a flagged provider, `models` is the **union** of the live listing
and the provider's manifest-configured `models[]` from `models.json` (see the
[`trustKeyScopedListing`](#key-scoped-listing-for-custom-providers-trustkeyscopedlisting)
section). A listing is only **key-listed**:
it does not verify that a prompt will work. Google results require
`generateContent`; known non-generation OpenAI model families are excluded,
but remaining IDs are not **prompt-verified**. Do not use static catalog entries
as verified models for that key. Known static IDs can be used with a supplied
key. Unknown IDs can create a session only when the native listing supplies
reliable positive input and output token limits (currently Google); otherwise
`POST /sessions` returns HTTP 400 for missing model metadata.

In Python, `await SidecarClient.get_models_for_api_key(provider, api_key)`
returns the full dictionary, including `models` and `modelListingSupported`.
Providers without `supportsSessionApiKey` return HTTP 400. The lookup is
request-local: the sidecar does not cache the supplied key or result.

## Custom providers and settings (agent dir)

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
| --- | --- |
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

## Session Transcripts

`RECORD_TRANSCRIPTS=1` (off by default) makes the sidecar persist every
session turn — the user prompt, assistant text, tool calls with their
arguments, tool results, and aggregated usage — as JSONL under
`~/.pi/sidecar/transcripts/{session_id}.jsonl`. One line is written per turn,
plus a `session_header` line on session creation (`created_at`, provider,
model, redacted system prompt, cwd, custom tool names). Turn records carry
the full redacted message array plus a `final_text` field with the assembled
response, usage under its documented names (`input`, `output`, `cache_read`,
`cache_write`, `cost_usd`, `cost_partial`, `duration_ms`), the stop reason,
and any collected error events. Prompts that reject without completing still
leave a turn record (submitted prompt, partial output, errors, usage) so
failed turns are visible to offline analysis.

Every string in a record — including object property names — passes through
the session's credential redactor before it is written, and a single record
is capped at 8 MiB measured in UTF-8 bytes (an oversized record is replaced
with a small placeholder line). Writes for a session are chained in turn
order and drained at shutdown, so completed turns are not lost and records
never interleave. Writes are fail-soft: a transcript failure is logged and
swallowed, never propagated into the prompt response. When disabled, the
feature performs zero I/O — no directory is created, no file is touched,
and no per-turn state is kept.

Retention is enforced opportunistically (at most one scan per minute) on
session creation **and** while turns are being written, and never deletes
the transcript of a session that is still open. Files belonging to active
sessions are excluded from both age and size pruning.

| Env var | Effect |
| --- | --- |
| `RECORD_TRANSCRIPTS` | `1`/`true`/`yes`/`on` enables recording; anything else (or unset) disables it |
| `PI_SIDECAR_TRANSCRIPTS_DIR` | Override the transcript directory (default `~/.pi/sidecar/transcripts`) |
| `PI_SIDECAR_TRANSCRIPTS_MAX_AGE_DAYS` | Delete transcript files older than this many days (`0`/unset disables age pruning) |
| `PI_SIDECAR_TRANSCRIPTS_MAX_SIZE_MB` | Delete oldest transcript files until the directory is under this budget (`0`/unset disables size pruning) |

**Container deployments:** the default directory lives under the user's
home directory, which is typically ephemeral in containers. Any deployment
that enables recording (e.g. a web app) MUST set `PI_SIDECAR_TRANSCRIPTS_DIR`
to a writable path on a persisted volume (a web app: a subdirectory of its
`/data` mount), or recorded transcripts are lost when the container is
replaced.

### Runtime recording toggle (#935)

The env value is the boot-time default; recording can also be flipped at
runtime, without a restart, over HTTP:

| Endpoint | Effect |
| --- | --- |
| `GET /transcripts/recording` | `{"enabled": bool, "source": "env" \| "override"}` — the effective state |
| `POST /transcripts/recording` | `{"enabled": true\|false}` — sets an in-memory override |
| `POST /transcripts/recording/reset` | Drops the override; the env default governs again |

The override affects **subsequent turns only** — an in-flight turn completes
under the state captured when its prompt started. A session whose recording
was enabled mid-session gets its `session_header` written lazily before its
first recorded turn, so files stay well-formed. The override is in-memory:
a restart restores the env default. The Python client exposes the same
surface as `await client.get_recording()`, `await client.set_recording(True)`
and `await client.reset_recording()`.

## Prompt response

`POST /sessions/:id/prompt` returns the turn's assembled answer, its usage, and
the turn's stop reason:

```json
{
  "text": "…",
  "usage": { "input_tokens": 12, "output_tokens": 34, "cost_usd": 0.001 },
  "stop_reason": "end_turn"
}
```

`stop_reason` is the SDK's own reason for ending the turn — the same value the
transcript records as `stop_reason` and the SSE feed consults for its terminal
event (`end_turn`, `stop`, `error`, `aborted`, …). It is passed through
unchanged: no new enum, no translation. It is `null` when the turn produced no
final assistant message and did not fail; a prompt that rejected is reported as
`error`, exactly as its transcript record is.

`error` and `stop_reason` are **independent**. Collected error events are
ancillary: an error event can precede an assistant message that stopped
normally, so a body can carry both `error` and `stop_reason: "end_turn"` — and
an errored response can have no partial `text` at all. Treat a turn as failed
when **either** `error` is present and non-empty **or** `stop_reason` is not a
normal stop (`end_turn` / `stop`). `error` says what went wrong, `stop_reason`
says how the turn ended; neither alone is the verdict. The Python client exposes
the same value as `AIResult.stop_reason`.

## Event streams (SSE)

`GET /sessions/:id/events` streams one session's turns as server-sent events so
a UI can render text while it is generated. The feed is **additive**: open it,
then send the prompt with `POST /sessions/:id/prompt` exactly as before. A
caller that never opens the feed behaves exactly as today — same request, same
response shape, same timing — and a dead or slow subscriber can never fail a
prompt.

| Event | Payload | Notes |
| --- | --- | --- |
| `session` | `{type, sessionId}` | sent on connect |
| `turn_start` | `{type, turnId}` | one per accepted prompt; `turnId` is monotonic per session |
| `text_delta` | `{type, turnId, delta}` | `delta` is already redacted server-side |
| `turn_end` | `{type, turnId, text, aborted}` | the turn finished; `aborted: true` after an abort |
| `error` | `{type, turnId, message}` | the turn failed; `message` comes from the already-redacted error list |
| `: keepalive` | — | SSE comment every 15 s; not an event |

Every frame is a single `data:` line holding JSON (`JSON.stringify`), because
model output routinely contains newlines and an unescaped payload would let a
delta forge its own frames. The event name lives in the payload's `type` field —
there is no SSE `event:` line — so listen with `onmessage` and switch on
`payload.type`; `addEventListener("text_delta", ...)` never fires.

**End of turn:** every `turnId` receives exactly one terminal event — either
`turn_end` or `error`, never both and never two. That event ends the turn; the
next `turn_start` starts the following one.

**`turn_end.text` is authoritative and is not `concat(deltas)`.** Deltas are
per-message, redacted through a bounded holdback, and are emitted before
boundary separators are spliced, so joining them does not reproduce the final
text. The holdback keeps the tail of a turn's text pending until one character
less than the **longest form of the `api_key` the server redacts** has arrived —
the key itself, or its percent/JSON-escaped spellings, which are longer — so a
secret the model echoes *split across two deltas*, plain or escaped, is replaced
as a whole instead of leaking as fragments; deltas therefore lag the model by up
to that many characters (0 when the session carries no `api_key`), and the
withheld tail is flushed as the last `text_delta`(s) immediately before the
terminal event, so nothing is lost.
Never join or persist deltas as if they were the answer — a client that needs
the text uses `turn_end.text`, which is the final post-boundary, post-redacted
text.

`turn_end` carries **no usage or cost** in v1. Take token counts and cost from
the `POST /sessions/:id/prompt` response, which still reports them unchanged.

**Abort:** `POST /sessions/:id/abort` during an open feed ends the turn with
`turn_end {aborted: true}`. The stream stays open and can be reused for the next
prompt; aborting with no turn in flight is a no-op.

**Limits.** 8 open streams per session and 32 process-wide; a request past
either cap is rejected with `429`, and an unknown session with `404` — both as
plain JSON, before any event data. A subscriber that leaves more than 1 MiB
buffered is dropped on its own, without touching the other subscribers. A
stream idle for 10 minutes is ended, where idle is measured on turn events
only: `: keepalive` comments do not reset the timer, so a subscribe-only client
is still reaped.

`Origin` and `Host` are validated for this endpoint only (mismatched → `403`),
so a DNS-rebinding page cannot read the feed. A request's `Origin`, when it is
present, must be loopback; `Host` must be the address the sidecar is bound to
or — when it is bound to a wildcard address (`0.0.0.0`, `DEV_MODE`) — a loopback
name or an IP literal, never a hostname. Reaching the feed under a service
hostname therefore requires binding that address explicitly. The rest of the
HTTP surface, including `/prompt`, keeps its current behaviour.

```js
const { session_id } = await (
  await fetch("http://127.0.0.1:9100/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "google", model: "gemini-2.5-flash" }),
  })
).json();

// Open the feed BEFORE prompting — deltas emitted before you connect are gone.
const source = new EventSource(`http://127.0.0.1:9100/sessions/${session_id}/events`);
source.onmessage = (msg) => {
  const event = JSON.parse(msg.data);
  if (event.type === "text_delta") process.stdout.write(event.delta);
  if (event.type === "turn_end") { source.close(); console.log(event.text); }
  if (event.type === "error") { source.close(); console.error(event.message); }
};

// The prompt itself is unchanged — the feed only observes it.
await fetch(`http://127.0.0.1:9100/sessions/${session_id}/prompt`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ message: "What is 2+2?" }),
});
```

The Python client wraps the flow: `SidecarClient.stream_prompt()` opens the feed,
sends the prompt, yields each frame's parsed payload as a dict, and closes the
feed once the turn's terminal event arrives.

```python
from pi_sidecar_client import SidecarClient

async with SidecarClient() as client:
    session_id = await client.create_session(provider="google", model="gemini-2.5-flash")
    try:
        async for event in client.stream_prompt(session_id, "What is 2+2?"):
            if event["type"] == "text_delta":
                print(event["delta"], end="", flush=True)
            elif event["type"] == "turn_end":
                final = event["text"]  # authoritative — not the joined deltas
            elif event["type"] == "error":
                raise RuntimeError(event["message"])
        print(final)
    finally:
        await client.delete_session(session_id)
```

## CLI Commands

After installing `@myk-org/pi-sidecar`, two CLI commands are available:

```bash
# Start the sidecar server (Node.js entry point)
npx pi-sidecar

# Start/stop via shell script (background mode, dev defaults on port 9201)
npx pi-sidecar-start
npx pi-sidecar-start --stop
npx pi-sidecar-start --help
```

On `SIGTERM` or `SIGINT` the server finishes running requests, closes its sessions and exits 0.

## License

Apache-2.0
