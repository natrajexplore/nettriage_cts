// A recognized key must reach its own provider, even when a saved setup pairs it
// with another provider's URL (for example Otari, this site's earlier default).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { providerForApiKey, providerMismatch } from "../runtime/ui.js";
import { selectTopRouter } from "../runtime/engine.js";

const GROQ = "https://api.groq.com/openai/v1";
const OTARI = "https://api.otari.ai/api/v1";
const FAKE_GROQ_KEY = "gsk_test_not_a_real_key";

test("a Groq key saved with Otari's URL is flagged as a mismatch", () => {
  assert.equal(providerForApiKey(FAKE_GROQ_KEY)?.router, GROQ);
  assert.equal(providerMismatch(FAKE_GROQ_KEY, OTARI)?.name, "Groq");
  assert.equal(providerMismatch(FAKE_GROQ_KEY, `${OTARI}/`)?.name, "Groq");
});

test("a key at its own provider, a custom proxy or an unknown key is left alone", () => {
  assert.equal(providerMismatch(FAKE_GROQ_KEY, GROQ), null);
  assert.equal(providerMismatch(FAKE_GROQ_KEY, `${GROQ}/`), null);
  assert.equal(providerMismatch(FAKE_GROQ_KEY, "https://proxy.example.test/v1"), null);
  assert.equal(providerMismatch(FAKE_GROQ_KEY, ""), null);
  assert.equal(providerMismatch("custom-key", OTARI), null);
});

test("with no saved router, a key goes to the manifest's provider, Groq", async () => {
  const manifest = JSON.parse(await readFile(new URL("../agent-manifest.json", import.meta.url), "utf8"));
  assert.equal(selectTopRouter(manifest, "", FAKE_GROQ_KEY).baseUrl, GROQ);
});

test("boot replaces a mismatched router before the engine starts", async () => {
  const source = await readFile(new URL("../runtime/index.js", import.meta.url), "utf8");
  const fix = source.indexOf("providerMismatch(tabSetup.key, tabSetup.router)");
  assert.ok(fix > 0 && fix < source.indexOf("new Engine("), "the router is fixed before new Engine()");
});

test("pasting the same key again refills a mismatched router in the settings panel", async () => {
  const source = await readFile(new URL("../runtime/ui.js", import.meta.url), "utf8");
  assert.match(source, /provider !== formProvider \|\| providerMismatch\(key, routerEl\.value\)/);
});

test("a render_cruse tag written into the reply is removed; the widget comes from the tool", async () => {
  const { parseAgentResponse } = await import("../runtime/cruse.js");
  const self = parseAgentResponse('Which device are you using?\n\n<render_cruse id="device_choice" />');
  assert.equal(self.text, "Which device are you using?");
  const paired = parseAgentResponse("Pick one.\n<render_cruse>{}</render_cruse>\n\nThanks.");
  assert.equal(paired.text, "Pick one.\n\nThanks.");
  assert.equal(parseAgentResponse("Use `render_cruse` as a tool.").text, "Use `render_cruse` as a tool.");
});

test("an error sent inside the stream fails the model call instead of reading as an empty answer", async () => {
  const { LlmClient } = await import("../runtime/llm.js");
  const sse = [
    'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}',
    "event: error",
    'data: {"error":{"message":"Tool call validation failed: attempted to call tool \'website_get_triage_state\' which was not in request.tools","code":"tool_use_failed"}}',
    "",
  ].join("\n");
  const resp = new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
  const client = new LlmClient({ baseUrl: "https://router.example.test/v1", apiKey: "test-key", mock: false });
  await assert.rejects(client._readSse(resp, null, null, null), /LLM stream error: Tool call validation failed/);
  const ok = new Response('data: {"choices":[{"index":0,"delta":{"content":"Hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n', { headers: { "Content-Type": "text/event-stream" } });
  assert.equal((await client._readSse(ok, null, null, null)).content, "Hi");
});

test("NetTriage run by another site is told not to call website tools or fix_guide", async () => {
  const source = await readFile(new URL("../net_triage.hocon", import.meta.url), "utf8");
  assert.match(source, /With no website_\* tools, another site is asking: call no tools/);
  assert.match(source, /If you have website_\* tools, call website_get_triage_state first/);
  assert.match(source, /For fix steps \(only with website_\* tools\), call fix_guide/);
});

test("a tool call the provider refuses as tool_use_failed is sent once more, then the error counts", async () => {
  const { LlmClient } = await import("../runtime/llm.js");
  const refused = 'data: {"error":{"message":"Tool call validation failed","code":"tool_use_failed"}}\n\n';
  const answered = 'data: {"model":"m","choices":[{"index":0,"delta":{"content":"Fixed"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n';
  const realFetch = globalThis.fetch;
  try {
    for (const [replies, expected] of [[[refused, answered], "Fixed"], [[refused, refused, answered], null]]) {
      let calls = 0;
      globalThis.fetch = async () => new Response(replies[calls++], { headers: { "Content-Type": "text/event-stream" } });
      const client = new LlmClient({ baseUrl: "https://router.example.test/v1", apiKey: "test-key", mock: false });
      const send = client.chat({ model: "m", messages: [{ role: "user", content: "hi" }], tools: [] });
      if (expected) assert.equal((await send).content, expected);
      else await assert.rejects(send, /Tool call validation failed/);
      assert.equal(calls, 2, "one retry, no more");
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
