import { fixtureGame } from "./fixtures.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BlockedReason, FinishReason, GenerateContentResponse, GoogleGenAI, ThinkingLevel, type GenerateContentParameters } from "@google/genai";
import { DatabaseSync } from "node:sqlite";
import { GeminiClient, GeminiResponseJsonSchema, GameEngine, ModelOutputError, SqliteGameStore, ConsoleMockClient, buildAgentPrompt, runGame } from "../src/index.js";

const prompt = { systemPrompt: "Private system instructions", userPrompt: "Private agent view" };
const context = { agentId: "alex", tick: 1 };
const valid = { reasoning: "Save for survival", actions: [{ type: "deposit_survival_fund", amount: 15 }] };
function response(text: string, finishReason = FinishReason.STOP): GenerateContentResponse {
  return Object.assign(new GenerateContentResponse(), { candidates: [{ finishReason, content: { parts: [{ text }] } }] });
}

test("Gemini receives separate system/user prompts, chosen model, and normalized structured-output schema", async () => {
  let request: GenerateContentParameters | undefined;
  const client = new GeminiClient({ apiKey: "test-key", model: "test-model", generateContent: async params => {
    request = params;
    return response(JSON.stringify(valid));
  } });
  assert.deepEqual(await client.generate(prompt, context), valid);
  assert.equal(request!.model, "test-model");
  assert.equal(request!.contents, prompt.userPrompt);
  assert.equal(request!.config!.systemInstruction, prompt.systemPrompt);
  assert.equal(request!.config!.responseMimeType, "application/json");
  assert.deepEqual(request!.config!.responseJsonSchema, GeminiResponseJsonSchema);
  const schema = JSON.stringify(GeminiResponseJsonSchema);
  assert.doesNotMatch(schema, /\"const\"|\"exclusiveMinimum\"|\"minLength\"|\"maxLength\"|\"\$schema\"/);
  assert.match(schema, /"enum":\["deposit_survival_fund"\]/);
  assert.match(schema, /"minimum":1/);
});

test("actual Google SDK serializes the request and parses the response using an offline fetch transport", async () => {
  let body: Record<string, unknown> | undefined;
  const ai = new GoogleGenAI({ apiKey: "test-key", httpOptions: { fetch: async (_url, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify(valid) }] }, finishReason: "STOP" }] }),
      { status: 200, headers: { "content-type": "application/json" } });
  } } });
  const client = new GeminiClient({ apiKey: "test-key", model: "test-model", thinkingLevel: "low", generateContent: params => ai.models.generateContent(params) });
  assert.deepEqual(await client.generate(prompt, context), valid);
  assert.match(JSON.stringify(body!.systemInstruction), /Private system instructions/);
  assert.match(JSON.stringify(body!.contents), /Private agent view/);
  const config = body!.generationConfig as Record<string, unknown>;
  assert.equal(config.responseMimeType, "application/json");
  assert.deepEqual(config.responseJsonSchema, GeminiResponseJsonSchema);
  assert.deepEqual(config.thinkingConfig, { thinkingLevel: "LOW" });
});

test("new and resumed Gemini turns use native schemas without duplicating them in prompt text", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-games-native-prompts-"));
  const store = new SqliteGameStore(join(dir, "game.sqlite"));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const engine = fixtureGame();
  await runGame(engine, new ConsoleMockClient(() => {}), { store });
  const fallback = buildAgentPrompt("alex", 1, engine.state);
  assert.match(fallback.systemPrompt, /AgentResponseSchema/);
  assert.match(fallback.systemPrompt, /"properties"/);
  let requests = 0;
  const client = new GeminiClient({ apiKey: "test-key", model: "test-model", generateContent: async params => {
    requests++;
    assert.match(String(params.config!.systemInstruction), /schema supplied through the API/);
    assert.doesNotMatch(String(params.config!.systemInstruction), /AgentResponseSchema|"properties"/);
    assert.deepEqual(params.config!.responseJsonSchema, GeminiResponseJsonSchema);
    return response(JSON.stringify({ reasoning: "Wait", actions: [] }));
  } });
  const restored = GameEngine.fromSnapshot(store.load()!.engine);
  const result = await runGame(restored, client, { store, maxTicks: 2 });
  assert.equal(result.resolvedTicks, 2);
  assert.equal(requests, 20);
});

test("thinking level reads the environment, normalizes values, and allows explicit overrides", async t => {
  const previous = process.env.GEMINI_THINKING_LEVEL;
  t.after(() => {
    if (previous === undefined) delete process.env.GEMINI_THINKING_LEVEL;
    else process.env.GEMINI_THINKING_LEVEL = previous;
  });
  let request: GenerateContentParameters | undefined;
  const options = { apiKey: "test-key", model: "test-model", generateContent: async (params: GenerateContentParameters) => {
    request = params;
    return response(JSON.stringify(valid));
  } };
  for (const level of ["minimal", "low", "medium", "high", "xhigh"]) {
    process.env.GEMINI_THINKING_LEVEL = ` ${level} `;
    const client = new GeminiClient(options);
    await client.generate(prompt, context);
    assert.equal(request!.config!.thinkingConfig!.thinkingLevel, level.toUpperCase());
  }
  process.env.GEMINI_THINKING_LEVEL = "high";
  const override = new GeminiClient({ ...options, thinkingLevel: "LoW" });
  assert.equal(override.thinkingLevel, ThinkingLevel.LOW);
  await override.generate(prompt, context);
  assert.equal(request!.config!.thinkingConfig!.thinkingLevel, ThinkingLevel.LOW);
  await new GeminiClient({ ...options, thinkingLevel: "" }).generate(prompt, context);
  assert.equal(Object.hasOwn(request!.config!, "thinkingConfig"), false);
  delete process.env.GEMINI_THINKING_LEVEL;
  await new GeminiClient(options).generate(prompt, context);
  assert.equal(Object.hasOwn(request!.config!, "thinkingConfig"), false);
  process.env.GEMINI_THINKING_LEVEL = " ";
  assert.equal(new GeminiClient(options).thinkingLevel, undefined);
  process.env.GEMINI_THINKING_LEVEL = "fast";
  assert.throws(() => new GeminiClient(options), /GEMINI_THINKING_LEVEL must be/);
  assert.throws(() => new GeminiClient({ ...options, thinkingLevel: "off" }), /GEMINI_THINKING_LEVEL must be/);
});

test("blocked, empty, truncated, and malformed output fail instead of silently skipping a turn", async () => {
  const blocked = Object.assign(new GenerateContentResponse(), { promptFeedback: { blockReason: BlockedReason.SAFETY } });
  for (const result of [blocked, response(""), response(JSON.stringify(valid), FinishReason.MAX_TOKENS), response("not JSON"), response("null")]) {
    const client = new GeminiClient({ apiKey: "test-key", model: "test-model", generateContent: async () => result });
    await assert.rejects(client.generate(prompt, context), error => error instanceof ModelOutputError && /alex, tick 1/.test(error.message));
  }
});

test("API errors identify the failed agent and redact the configured API key", async () => {
  const client = new GeminiClient({ apiKey: "fake-secret-key", model: "test-model", generateContent: async () => { throw new Error("HTTP 429 fake-secret-key"); } });
  await assert.rejects(client.generate(prompt, context), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Gemini request failed.*alex.*429/);
    assert.doesNotMatch(error.message, /fake-secret-key/);
    return true;
  });
  assert.throws(() => new GeminiClient({ apiKey: "", model: "test-model" }), /Set GEMINI_API_KEY/);
  assert.throws(() => new GeminiClient({ apiKey: "test-key", model: " " }), /model must not be empty/);
  assert.throws(() => new GeminiClient({ apiKey: "test-key", timeoutMs: 0 }), /timeout/);
});

test("Gemini failures retain raw output in SQLite and a resumed turn finishes with validated responses", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-games-gemini-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "game.sqlite");
  let store = new SqliteGameStore(path);
  const engine = fixtureGame({ seed: 1, agents: ["alex", "maya"].map(id => ({ id, name: id, archetype: "Patient" })) });
  await assert.rejects(runGame(engine, new GeminiClient({ apiKey: "test-key", model: "test-model", generateContent: async () => response("BROKEN_JSON") }), { store }), /invalid JSON/);
  assert.equal(store.load()!.engine.stage, "prepared");
  assert.ok(store.load()!.pendingTurn!.prompts.every(p => p.response === null));
  store.close();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare("SELECT status, response_json FROM model_calls").get()!;
    assert.equal(row.status, "error");
    assert.match(String(row.response_json), /BROKEN_JSON/);
  } finally { db.close(); }
  store = new SqliteGameStore(path);
  try {
    const restored = GameEngine.fromSnapshot(store.load()!.engine);
    const client = new GeminiClient({ apiKey: "test-key", model: "test-model", generateContent: async () => response(JSON.stringify(valid)) });
    const result = await runGame(restored, client, { store, maxTicks: 1 });
    assert.equal(result.resolvedTicks, 1);
    assert.equal(result.promptsSent, 2);
    assert.equal(restored.state.agents.alex!.walletBalance, 11);
    assert.equal(restored.state.agents.alex!.survivalFund.deposited, 15);
    assert.equal(store.load()!.pendingTurn, null);
  } finally { store.close(); }
});

test("Zod still rejects structurally invalid Gemini JSON and enforces unsupported string-length limits", async () => {
  for (const payload of [{ reasoning: "No actions field" }, { reasoning: "Too long", actions: [{ type: "send_public_message", content: "x".repeat(401) }] }]) {
    const engine = fixtureGame({ seed: 1 });
    const client = new GeminiClient({ apiKey: "test-key", model: "test-model", generateContent: async () => response(JSON.stringify(payload)) });
    await assert.rejects(runGame(engine, client, { maxTicks: 1 }));
    assert.equal(engine.state.publicFeed.length, 0);
    assert.equal(engine.state.agents.alex!.walletBalance, 26);
  }
});

test("CLI requires a key before creating a database and rejects invalid limits without network calls", t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-games-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "game.sqlite");
  const main = fileURLToPath(new URL("../src/main.js", import.meta.url));
  const cli = (...args: string[]) => spawnSync(process.execPath, [main, ...args], { cwd: dir, encoding: "utf8", timeout: 5000,
    env: { ...process.env, GEMINI_API_KEY: "", GOOGLE_API_KEY: "", GEMINI_MODEL: "test-model", GEMINI_THINKING_LEVEL: "" } });
  const missing = cli("--db", path);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Set GEMINI_API_KEY/);
  assert.equal(existsSync(path), false);
  for (const limit of ["0", "-1", "1.5", "Infinity", "abc", ""]) {
    const result = cli("--mock", "--db", path, `--max-ticks=${limit}`);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /positive integer/);
  }
  assert.equal(existsSync(path), false);
  assert.equal(cli("--mock", "--model", "", "--db", path).status, 1);
  assert.match(cli("--help").stdout, /--mock/);
});
