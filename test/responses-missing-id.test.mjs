import test from "node:test";
import assert from "node:assert/strict";
import { OpenAiResponsesClient } from "../lib/openai-client.js";

for (const mode of ["non-stream", "stream-done", "stream-pending"]) {
  test(`Responses: ${mode} returns calls without call_id for agent normalization`, async () => {
    const call = { type: "function_call", id: "fc_1", name: "read_file", arguments: "{}" };
    let body;
    if (mode === "non-stream") {
      body = JSON.stringify({ status: "completed", output: [call] });
    } else {
      const events = [{ type: "response.output_item.added", item: call }];
      if (mode === "stream-done") events.push({ type: "response.output_item.done", item: call });
      events.push({ type: "response.completed" });
      body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    }
    const client = new OpenAiResponsesClient({
      baseUrl: "https://example.com/v1",
      apiKey: "test",
      stream: mode !== "non-stream",
      fetch: async () => new Response(body, { status: 200 }),
    });
    const events = [];
    for await (const event of client.complete({ model: "test", messages: [] }, new AbortController().signal)) {
      events.push(event);
    }
    assert.equal(events.find((event) => event.type === "tool_calls").calls[0].id, "");
  });
}
