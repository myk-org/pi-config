/**
 * Session-search store, harvest, and recent-session scan tests (issues #915, #1342).
 * Run: npx tsx --test tests/node/orchestrator/session-search.test.ts
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  searchSessions,
  extractSessionSummaries,
  registerSessionSearch,
  redactSecrets,
  clearSessionScanCache,
} from "../../../extensions/orchestrator/session-search.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

function makeCwd(): string {
  return makeTempDir("session-search-");
}

function makeSessionJsonl(lines: unknown[], trailingNewline = true): string {
  const joined = lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n");
  return trailingNewline ? joined + "\n" : joined;
}

function makeUserMsg(text: string, timestamp: string, asBlocks = true): Record<string, unknown> {
  return {
    type: "message",
    id: `msg-${Math.random().toString(36).slice(2, 8)}`,
    parentId: null,
    timestamp,
    message: {
      role: "user",
      content: asBlocks ? [{ type: "text", text }] : text,
    },
  };
}

function registerHandlers(): {
  tools: Map<string, any>;
  handlers: Map<string, Array<(...args: any[]) => any>>;
} {
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (event: string, fn: (...args: any[]) => any) => {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
  } as any;

  withSubagentChildEnv(undefined, () => {
    registerSessionSearch(pi);
    assert.ok(tools.get("session_search"), "session_search tool must be registered in parent orchestrator");
    return undefined;
  });

  return { tools, handlers };
}

let prevAgentDirForSuite: string | undefined;

beforeEach(() => {
  clearSessionScanCache();
  prevAgentDirForSuite = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = makeTempDir("session-search-agent-");
});

afterEach(() => {
  if (prevAgentDirForSuite === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDirForSuite;
});

describe("session-search JSONL store", () => {

  it("migrates a legacy JSON store on first access", () => {
    const cwd = makeCwd();
    try {
      const dataDir = path.join(cwd, ".pi", "data");
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(
        path.join(dataDir, "session-search.json"),
        JSON.stringify({
          entries: [
            { sessionId: "legacy-1", timestamp: "2026-01-01T00:00:00Z", summary: "Legacy summary about migration testing" },
          ],
        }),
      );

      const results = searchSessions(cwd, "migration testing", 5);
      assert.equal(results.length, 1);
      assert.equal(results[0]!.sessionId, "legacy-1");
      assert.ok(fs.existsSync(path.join(dataDir, "state.db")));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("extractSessionSummaries (pi session file harvest)", () => {
  it("extracts compaction and branch summaries while skipping short or corrupt lines", () => {
    const dir = makeCwd();
    try {
      const file = path.join(dir, "session.jsonl");
      const lines = [
        JSON.stringify({ type: "message", role: "user", content: "hello" }),
        JSON.stringify({
          type: "compaction",
          summary: "The user worked on the memory system hardening pass and reviewed the conflict gate design in detail.",
          firstKeptEntryId: "abc",
        }),
        "{corrupt json line",
        JSON.stringify({
          type: "branch_summary",
          summary: "Explored an alternative approach using vector-only conflict detection before returning to polarity heuristics.",
        }),
        JSON.stringify({ type: "compaction", summary: "too short" }),
      ];
      fs.writeFileSync(file, lines.join("\n"));

      const summaries = extractSessionSummaries(file);
      assert.equal(summaries.length, 2);
      assert.match(summaries[0]!, /memory system hardening/);
      assert.match(summaries[1]!, /vector-only conflict detection/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts secrets in extracted compaction summaries", () => {
    const dir = makeCwd();
    try {
      const file = path.join(dir, "session.jsonl");
      const fakeGhToken = "ghp_" + "A".repeat(36);
      fs.writeFileSync(
        file,
        makeSessionJsonl([
          {
            type: "compaction",
            summary: `Reviewed authentication flow using token ${fakeGhToken} and verified retry backoff behavior.`,
          },
        ]),
      );

      const summaries = extractSessionSummaries(file);
      assert.equal(summaries.length, 1);
      assert.ok(!summaries[0]!.includes(fakeGhToken));
      assert.match(summaries[0]!, /\[REDACTED\]/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("recent uncompacted session JSONL scanning (issue #1342)", () => {

  it("skips a truncated trailing JSON line in an abnormally terminated session", () => {
    const cwd = makeCwd();
    const sessionsDir = makeTempDir("sessions-crash-");
    try {
      const sid = "crashed-session-1234";
      const file = path.join(sessionsDir, `2026-11-20T12-00-00-000Z_${sid}.jsonl`);
      fs.writeFileSync(
        file,
        makeSessionJsonl(
          [
            { type: "session", version: 3, id: sid, timestamp: "2026-11-20T12:00:00.000Z", cwd },
            makeUserMsg("Investigating kubernetes pod eviction loop on staging cluster", "2026-11-20T12:01:00.000Z", false),
            '{"type":"message","message":{"role":"user","content":"truncated mid-write',
          ],
          false,
        ),
      );

      const results = searchSessions(cwd, "kubernetes eviction", 5, { sessionsDir });
      assert.equal(results.length, 1);
      assert.equal(results[0]!.sessionId, sid);
      assert.match(results[0]!.snippet, /eviction/i);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  it("replaces stale content when a session file is truncated or rewritten shorter", () => {
    const cwd = makeCwd();
    const sessionsDir = makeTempDir("sessions-rewrite-");
    try {
      const sid = "active-rewrite-03";
      const file = path.join(sessionsDir, `2026-11-21T10-00-00-000Z_${sid}.jsonl`);
      fs.writeFileSync(
        file,
        makeSessionJsonl([
          { type: "session", version: 3, id: sid, timestamp: "2026-11-21T10:00:00.000Z", cwd },
          makeUserMsg("Original prometheus scrape timeout investigation notes", "2026-11-21T10:01:00.000Z"),
          makeUserMsg("Extra detail line that makes the original file longer", "2026-11-21T10:02:00.000Z"),
        ]),
      );

      searchSessions(cwd, "prometheus scrape", 5, { sessionsDir });
      fs.writeFileSync(
        file,
        makeSessionJsonl([
          { type: "session", version: 3, id: sid, timestamp: "2026-11-21T10:00:00.000Z", cwd },
          makeUserMsg("Rewritten graphql schema federation", "2026-11-21T10:10:00.000Z"),
        ]),
      );

      const results = searchSessions(cwd, "graphql federation", 5, { sessionsDir });
      assert.equal(results.length, 1);
      assert.equal(results[0]!.sessionId, sid);
      assert.equal(searchSessions(cwd, "prometheus scrape", 5, { sessionsDir }).length, 0);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  it("handles incremental append after a non-newline-terminated line without duplicating it", () => {
    const cwd = makeCwd();
    const sessionsDir = makeTempDir("sessions-pending-nl-");
    try {
      const sid = "pending-nl-session";
      const file = path.join(sessionsDir, `2026-11-21T11-00-00-000Z_${sid}.jsonl`);
      fs.writeFileSync(
        file,
        makeSessionJsonl(
          [
            { type: "session", version: 3, id: sid, timestamp: "2026-11-21T11:00:00.000Z", cwd },
            makeUserMsg("Investigating radix trie lookup latency", "2026-11-21T11:01:00.000Z"),
          ],
          false,
        ),
      );

      assert.equal(searchSessions(cwd, "radix trie", 5, { sessionsDir }).length, 1);

      fs.appendFileSync(
        file,
        "\n" +
          JSON.stringify(
            makeUserMsg("Follow-up on bloom filter false positive rate", "2026-11-21T11:02:00.000Z"),
          ) +
          "\n",
      );

      const firstHits = searchSessions(cwd, "radix trie", 5, { sessionsDir });
      assert.equal(firstHits.length, 1);
      assert.equal(firstHits[0]!.snippet.split("radix trie").length - 1, 1);
      assert.equal(searchSessions(cwd, "bloom filter", 5, { sessionsDir }).length, 1);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  it("keeps post-compaction turns searchable while deduplicating compaction summaries per session", () => {
    const cwd = makeCwd();
    const sessionsDir = makeTempDir("sessions-post-compact-");
    try {
      const sid = "multi-day-session-42";
      const file = path.join(sessionsDir, `2026-11-20T09-00-00-000Z_${sid}.jsonl`);
      const compactionSummary =
        "Day 1 work completed the OAuth PKCE token refresh overhaul and added regression tests for clock skew.";
      fs.writeFileSync(
        file,
        makeSessionJsonl([
          { type: "session", version: 3, id: sid, timestamp: "2026-11-20T09:00:00.000Z", cwd },
          makeUserMsg("Early pre-compaction brainstorm about obsolete legacy-widget", "2026-11-20T09:05:00.000Z"),
          { type: "compaction", summary: compactionSummary, timestamp: "2026-11-20T12:00:00.000Z" },
          makeUserMsg("Day 2 task: benchmark websocket reconnection jitter in pidiff", "2026-11-21T14:00:00.000Z"),
        ]),
      );
      const dataDir = path.join(cwd, ".pi", "data");
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(
        path.join(dataDir, "session-search.jsonl"),
        JSON.stringify({
          entries: [{ sessionId: sid, timestamp: "2026-11-20T12:00:05.000Z", summary: compactionSummary }],
        }) + "\n",
      );

      assert.equal(searchSessions(cwd, "OAuth PKCE", 5, { sessionsDir }).length, 1);
      assert.equal(searchSessions(cwd, "legacy-widget", 5, { sessionsDir }).length, 0);

      const day2 = searchSessions(cwd, "websocket reconnection jitter", 5, { sessionsDir });
      assert.equal(day2.length, 1);
      assert.equal(day2[0]!.sessionId, sid);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  it("preserves a message starting at the exact 4MB tail-window boundary", () => {
    const cwd = makeCwd();
    const sessionsDir = makeTempDir("sessions-oversized-boundary-");
    try {
      const sid = "exact-boundary-session-92";
      const file = path.join(sessionsDir, `2026-11-22T07-45-00-000Z_${sid}.jsonl`);
      const maxScanBytes = 4 * 1024 * 1024;
      const header =
        JSON.stringify({
          type: "session",
          version: 3,
          id: sid,
          timestamp: "2026-11-22T07:45:00.000Z",
          cwd,
        }) + "\n";
      const boundaryLine =
        JSON.stringify(
          makeUserMsg("Exact boundary-record-marker message right at startOffset", "2026-11-22T07:46:00.000Z"),
        ) + "\n";

      // Construct tail so Buffer.byteLength(boundaryLine + filler) === maxScanBytes exactly,
      // meaning startOffset = st.size - maxScanBytes lands right after header's trailing '\n'.
      const fillerTemplatePrefix = '{"type":"message","message":{"role":"toolResult","content":[{"type":"text","text":"';
      const fillerTemplateSuffix = '"}]}}\n';
      const remainingBytes = maxScanBytes - Buffer.byteLength(boundaryLine);
      const padLen = remainingBytes - Buffer.byteLength(fillerTemplatePrefix) - Buffer.byteLength(fillerTemplateSuffix);
      assert.ok(padLen > 0);
      const fillerLine = `${fillerTemplatePrefix}${"p".repeat(padLen)}${fillerTemplateSuffix}`;
      const fullContent = header + boundaryLine + fillerLine;
      assert.equal(Buffer.byteLength(fullContent) - maxScanBytes, Buffer.byteLength(header));

      fs.writeFileSync(file, fullContent);

      const hits = searchSessions(cwd, "boundary-record-marker", 5, { sessionsDir });
      assert.equal(hits.length, 1);
      assert.equal(hits[0]!.sessionId, sid);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });
});

describe("session-search sanitization and subagent filtering", () => {
  it("redacts prefixed env keys, API tokens, auth headers, and URL credentials in redactSecrets", () => {
    const fakeOpenAiKey = "sk-proj-" + "x".repeat(30);
    const fakeAuthHeader = "Authorization: Bearer " + "b".repeat(32);
    const fakeUrl = ["https://alice", "supersecretpass@registry.example.com/pkg"].join(":");
    const envVal = "val_" + "q".repeat(16);
    const ghVal = "tok_" + "w".repeat(16);
    const jsonVal = "jsn_" + "r".repeat(16);
    const sample = [
      fakeOpenAiKey,
      fakeAuthHeader,
      fakeUrl,
      `api_key=bare_${"m".repeat(14)}`,
      `OPENAI_API_KEY=${envVal}`,
      `GITHUB_TOKEN=${ghVal}`,
      JSON.stringify({ OPENAI_API_KEY: jsonVal }),
    ].join(" ");

    const redacted = redactSecrets(sample);
    assert.ok(!redacted.includes(fakeOpenAiKey));
    assert.ok(!redacted.includes("b".repeat(32)));
    assert.ok(!redacted.includes("supersecretpass"));
    assert.ok(!redacted.includes("m".repeat(14)));
    assert.ok(!redacted.includes(envVal));
    assert.ok(!redacted.includes(ghVal));
    assert.ok(!redacted.includes(jsonVal));
  });

  it("redacts full quoted credential values containing commas, semicolons, and escaped quotes", () => {
    const doubleQuotedSuffix = "SUFFIX_" + "d".repeat(10);
    const singleQuotedSuffix = "SUFFIX_" + "s".repeat(10);
    const escapedSuffix = "SUFFIX_" + "e".repeat(10);
    const truncatedSuffix = "SUFFIX_" + "t".repeat(10);
    const sample = [
      `${["OPENAI", "API_KEY"].join("_")}="abcdefgh,${doubleQuotedSuffix}"`,
      `${["DB", "PASSWORD"].join("_")}='part1;${singleQuotedSuffix}'`,
      `${["GITHUB", "TOKEN"].join("_")}="abc\\"def,${escapedSuffix}"`,
      `${["API", "KEY"].join("_")}="abcdefgh,${truncatedSuffix}`,
    ].join(" ");

    const redacted = redactSecrets(sample);
    assert.ok(!redacted.includes(doubleQuotedSuffix));
    assert.ok(!redacted.includes(singleQuotedSuffix));
    assert.ok(!redacted.includes(escapedSuffix));
    assert.ok(!redacted.includes(truncatedSuffix));
    assert.match(redacted, /OPENAI_API_KEY="\[REDACTED\]"/);
    assert.match(redacted, /DB_PASSWORD='\[REDACTED\]'/);
  });

  it("skips async subagent session files", () => {
    const cwd = makeCwd();
    const sessionsDir = makeTempDir("sessions-subagent-");
    try {
      fs.writeFileSync(
        path.join(sessionsDir, "2026-11-22T10-05-00-000Z_async-code-reviewer-quality-abc123.jsonl"),
        makeSessionJsonl([
          {
            type: "session",
            version: 3,
            id: "async-code-reviewer-quality-abc123",
            timestamp: "2026-11-22T10:05:00.000Z",
            cwd,
          },
          makeUserMsg("Reviewing subagent-only-keyword diff in isolation", "2026-11-22T10:05:01.000Z"),
        ]),
      );

      assert.equal(searchSessions(cwd, "subagent-only-keyword", 5, { sessionsDir }).length, 0);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  it("redacts secrets in snippets returned from scanned session files", () => {
    const cwd = makeCwd();
    const sessionsDir = makeTempDir("sessions-redact-snippet-");
    try {
      const sid = "clean-session-77";
      const fakeOpenAiKey = "sk-proj-" + "x".repeat(30);
      const fakeUrl = ["https://alice", "supersecretpass@registry.example.com/pkg"].join(":");
      const liveEnvVal = "live_" + "v".repeat(16);
      fs.writeFileSync(
        path.join(sessionsDir, `2026-11-22T10-00-00-000Z_${sid}.jsonl`),
        makeSessionJsonl([
          { type: "session", version: 3, id: sid, timestamp: "2026-11-22T10:00:00.000Z", cwd },
          makeUserMsg(
            `Deploying webhook proxy with OPENAI_API_KEY=${liveEnvVal} ${fakeOpenAiKey} ${fakeUrl}`,
            "2026-11-22T10:03:00.000Z",
          ),
        ]),
      );

      const hits = searchSessions(cwd, "webhook proxy", 5, { sessionsDir });
      assert.equal(hits.length, 1);
      assert.equal(hits[0]!.sessionId, sid);
      assert.ok(!hits[0]!.snippet.includes(liveEnvVal));
      assert.ok(!hits[0]!.snippet.includes(fakeOpenAiKey));
      assert.ok(!hits[0]!.snippet.includes("supersecretpass"));
      assert.match(hits[0]!.snippet, /\[REDACTED\]/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });
});

describe("registerSessionSearch PI_SUBAGENT_CHILD and lifecycle hooks", () => {

  it("redacts secrets in session_shutdown fallback entries", () => {
    const { handlers } = registerHandlers();
    const cwd = makeCwd();
    const sessionsDir = makeTempDir("sessions-shutdown-redact-");
    try {
      const startFn = handlers.get("session_start")?.[0];
      const inputFn = handlers.get("input")?.[0];
      const shutdownFn = handlers.get("session_shutdown")?.[0];
      assert.ok(startFn && inputFn && shutdownFn);

      const liveSid = "shutdown-fallback-session";
      const fakeKey = "sk-ant-" + "z".repeat(28);
      startFn({}, { cwd, sessionManager: { getSessionId: () => liveSid, getSessionFile: () => "" } });
      inputFn({ text: `Configuring telemetry exporter with key ${fakeKey}` }, { cwd });
      shutdownFn({}, { cwd });

      const hits = searchSessions(cwd, "telemetry exporter", 5, { sessionsDir });
      assert.equal(hits.length, 1);
      assert.equal(hits[0]!.sessionId, liveSid);
      assert.ok(!hits[0]!.snippet.includes(fakeKey));
      assert.match(hits[0]!.snippet, /\[REDACTED\]/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  it("persists post-compaction sessionMessages during session_shutdown when file has summaries", () => {
    const { handlers } = registerHandlers();
    const cwd = makeCwd();
    const sessionsDir = makeTempDir("sessions-post-compact-shutdown-");
    try {
      const sid = "post-compact-shutdown-sid";
      const file = path.join(sessionsDir, `2026-11-22T16-00-00-000Z_${sid}.jsonl`);
      fs.writeFileSync(
        file,
        makeSessionJsonl([
          { type: "session", version: 3, id: sid, timestamp: "2026-11-22T16:00:00.000Z", cwd },
          {
            type: "compaction",
            summary: "Earlier compaction summary documenting grpc-keepalive-tuning across load balancers.",
            timestamp: "2026-11-22T16:10:00.000Z",
          },
        ]),
      );

      const startFn = handlers.get("session_start")?.[0];
      const inputFn = handlers.get("input")?.[0];
      const compactFn = handlers.get("session_compact")?.[0];
      const shutdownFn = handlers.get("session_shutdown")?.[0];
      assert.ok(startFn && inputFn && compactFn && shutdownFn);

      startFn({}, { cwd, sessionManager: { getSessionId: () => sid, getSessionFile: () => file } });
      inputFn({ text: "Pre-compaction message that compaction replaces" }, { cwd });
      compactFn(
        {
          willRetry: false,
          compactionEntry: {
            summary: "Earlier compaction summary documenting grpc-keepalive-tuning across load balancers.",
          },
        },
        { cwd },
      );
      inputFn({ text: "Post-compaction turn about shutdown-surviving-tail-topic" }, { cwd });
      shutdownFn({}, { cwd });

      // Verify post-compaction turn was persisted to the store even without scanning sessionsDir
      const emptyDir = makeTempDir("sessions-empty-");
      try {
        assert.equal(searchSessions(cwd, "grpc-keepalive-tuning", 5, { sessionsDir: emptyDir }).length, 1);
        assert.equal(searchSessions(cwd, "shutdown-surviving-tail-topic", 5, { sessionsDir: emptyDir }).length, 1);
      } finally {
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });
});
