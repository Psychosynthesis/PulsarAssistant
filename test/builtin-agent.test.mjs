import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";

// Build the agent in memory without adding a second copy of its large bundle to lib/.
const require = createRequire(import.meta.url);
const result = buildSync({
  entryPoints: [path.resolve("src/builtin/agent.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["atom", "electron"],
  write: false,
  logLevel: "silent",
});
const mod = { exports: {} };
new Function("require", "module", "exports", result.outputFiles[0].text)(require, mod, mod.exports);
const { BuiltinAgent } = mod.exports;

function createAgent(hostOverrides = {}) {
  const host = {
    async sessionUpdate() {},
    async readTextFile() { return { content: "file contents" }; },
    async writeTextFile() {},
    async moveTextFile() {},
    async requestPermission() { return { outcome: { outcome: "selected", optionId: "allow-once" } }; },
    ...hostOverrides,
  };
  const target = {
    id: "test", name: "Test", kind: "openai", model: "test",
    baseUrl: "https://example.com", apiKey: "test", stream: false,
    apiFormat: "chat-completions", webSearch: "off",
  };
  return new BuiltinAgent(host, target, () => ({
    allowCommands: false,
    toolCallDelayMs: 0,
    toolOutputCompactInterval: 0,
    maxTurnRequests: 20,
  }));
}

function call(id) {
  return { id, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "example.txt" }) } };
}

function addGroup(messages, ids) {
  messages.push({ id: `assistant-${ids.join("-")}`, timestamp: 1, role: "assistant", content: null, tool_calls: ids.map(call) });
  for (const id of ids) {
    messages.push({ id: `result-${id}`, timestamp: 1, role: "tool", tool_call_id: id, content: `result ${id}` });
  }
}

async function newSession(agent) {
  return (await agent.newSession({ cwd: process.cwd(), mcpServers: [] })).sessionId;
}

const prompt = (sessionId) => ({ sessionId, prompt: [{ type: "text", text: "continue" }] });

test("manual compaction retains ten calls and complete boundary groups", async () => {
  const agent = createAgent();
  const sessionId = await newSession(agent);
  const messages = agent.getSessionMessages(sessionId);
  addGroup(messages, ["old1", "old2"]);
  addGroup(messages, ["boundary1", "boundary2", "boundary3"]);
  for (let i = 0; i < 8; i++) addGroup(messages, [`recent${i}`]);

  assert.deepEqual(await agent.compactContext(sessionId), { compactedCount: 2 });
  const remaining = agent.getSessionMessages(sessionId);
  const calls = remaining.flatMap((m) => m.tool_calls ?? []);
  assert.equal(calls.length, 11);
  assert.deepEqual(calls.slice(0, 3).map((c) => c.id), ["boundary1", "boundary2", "boundary3"]);
  assert.equal(remaining.filter((m) => m.role === "tool").length, 11);
  assert.deepEqual(await agent.compactContext(sessionId), { compactedCount: 0 });
});

test("compaction during a turn preserves current results and normalizes missing IDs", async () => {
  let agent;
  let sessionId;
  let compactResult;
  const requests = [];
  agent = createAgent({
    async sessionUpdate({ update }) {
      if (!compactResult && update.sessionUpdate === "tool_call_update" && update.status === "in_progress") {
        compactResult = await agent.compactContext(sessionId);
      }
    },
  });
  sessionId = await newSession(agent);
  const messages = agent.getSessionMessages(sessionId);
  for (let i = 0; i < 12; i++) addGroup(messages, [`old${i}`]);
  agent.client = {
    async *complete(request) {
      requests.push(JSON.parse(JSON.stringify(request.messages)));
      if (requests.length === 1) {
        yield { type: "tool_calls", calls: [call(""), call(" "), call("provided-id")] };
      } else {
        yield { type: "text", text: "done" };
      }
    },
  };
  await agent.prompt(prompt(sessionId));

  assert.deepEqual(compactResult, { compactedCount: 0, deferred: true });
  assert.equal(requests.length, 2);
  const second = requests[1];
  const groups = second.filter((m) => m.role === "assistant" && m.tool_calls?.length);
  assert.equal(groups.flatMap((m) => m.tool_calls).length, 10);
  const current = groups.at(-1).tool_calls;
  assert.ok(current[0].id.trim());
  assert.ok(current[1].id.trim());
  assert.notEqual(current[0].id, current[1].id);
  assert.equal(current[2].id, "provided-id");
  assert.deepEqual(second.slice(-3).map((m) => m.tool_call_id), current.map((c) => c.id));
  assert.ok(second.slice(-3).every((m) => m.role === "tool" && m.content.includes("file contents")));
});

test("cancelled calls with missing IDs remain linked to their results", async () => {
  let agent;
  let sessionId;
  agent = createAgent({
    async readTextFile() {
      await agent.cancel({ sessionId });
      return { content: "first result" };
    },
  });
  sessionId = await newSession(agent);
  agent.client = {
    async *complete() { yield { type: "tool_calls", calls: [call(""), call("")] }; },
  };
  assert.equal((await agent.prompt(prompt(sessionId))).stopReason, "cancelled");
  const history = agent.getSessionMessages(sessionId);
  const calls = history.find((m) => m.role === "assistant" && m.tool_calls)?.tool_calls;
  const results = history.filter((m) => m.role === "tool");
  assert.deepEqual(results.map((m) => m.tool_call_id), calls.map((c) => c.id));
  assert.match(results[1].content, /cancelled/i);
});
