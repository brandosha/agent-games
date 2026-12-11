import { fixtureGame } from "./fixtures.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GenerateContentResponse } from "@google/genai";
import { GameEngine, GeminiClient, ModelUsageSummary, SqliteGameStore, runGame, type ModelRequestMetadata } from "../src/index.js";

const prompt = { systemPrompt: "Rules", userPrompt: "State" };
const valid = { reasoning: "Wait", actions: [] };
function client(text = JSON.stringify(valid), withUsage = true): GeminiClient {
  return new GeminiClient({ apiKey: "test-key", model: "test-model", thinkingLevel: "high", generateContent: async () =>
    Object.assign(new GenerateContentResponse(), {
      modelVersion: "served-model", candidates: [{ finishReason: "STOP", content: { parts: [{ text }] } }],
      ...(withUsage ? { usageMetadata: { promptTokenCount: 2000, cachedContentTokenCount: 1500, candidatesTokenCount: 30, thoughtsTokenCount: 100 } } : {}),
    }) });
}

test("usage is reported before parsing, for turns and summaries, with unknown counters omitted", async () => {
  const reports: ModelRequestMetadata[] = [];
  const context = { agentId: "a", tick: 1, reportMetadata: (metadata: ModelRequestMetadata) => reports.push(metadata) };
  await client().generate(prompt, context);
  await client('{"summary":"Memory"}').summarize(prompt, context);
  await assert.rejects(client("broken JSON").generate(prompt, context), /invalid JSON/);
  assert.equal(reports.length, 3);
  for (const metadata of reports) {
    assert.equal(metadata.model, "test-model");
    assert.equal(metadata.modelVersion, "served-model");
    assert.equal(metadata.thinkingLevel, "high");
    assert.equal(metadata.inputTokens, 2000);
    assert.equal(metadata.cachedInputTokens, 1500);
    assert.equal(metadata.outputTokens, 30);
    assert.equal(metadata.thinkingTokens, 100);
    assert.ok(metadata.elapsedMs >= 0);
  }
  await client(JSON.stringify(valid), false).generate(prompt, context);
  assert.equal(Object.hasOwn(reports[3]!, "inputTokens"), false);
  assert.equal(Object.hasOwn(reports[3]!, "cachedInputTokens"), false);
  const failed = new GeminiClient({ apiKey: "test-key", generateContent: async () => { throw new Error("Network failure"); } });
  await assert.rejects(failed.generate(prompt, context), /Network failure/);
  assert.ok(reports[4]!.elapsedMs >= 0);
  assert.equal(Object.hasOwn(reports[4]!, "inputTokens"), false);
});

test("summary excludes unknown cache usage from the hit-rate denominator", () => {
  const summary = new ModelUsageSummary();
  summary.record(undefined);
  summary.record({ model: "m", elapsedMs: 1, inputTokens: 9000 });
  assert.match(summary.format(), /cache read unknown/);
  summary.record({ model: "m", elapsedMs: 1, inputTokens: 2000, cachedInputTokens: 1500 });
  summary.record({ model: "m", elapsedMs: 1, inputTokens: 1000, cachedInputTokens: 0 });
  assert.match(summary.format(), /12000 reported input tokens \(3\/4 calls\)/);
  assert.match(summary.format(), /cache read 50.0% \(2\/4 calls with both counters\)/);
});

test("request metadata persists for successful and malformed responses and scripted clients remain compatible", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-games-usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "game.sqlite");
  const store = new SqliteGameStore(path);
  const engine = fixtureGame({ seed: 1, agents: ["a", "b"].map(id => ({ id, name: id, archetype: "Patient" })) });
  const summary = new ModelUsageSummary();
  try {
    await assert.rejects(runGame(engine, client("broken"), { store, maxTicks: 1, usageSummary: summary }));
    await runGame(engine, client(), { store, maxTicks: 1, usageSummary: summary });
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = db.prepare("SELECT status, metadata_json FROM model_calls").all();
      assert.equal(rows.length, 4);
      assert.equal(rows[0]!.status, "error");
      for (const row of rows) assert.equal(JSON.parse(String(row.metadata_json)).cachedInputTokens, 1500);
    } finally { db.close(); }
    await runGame(engine, { async generate() { return valid; } }, { store, maxTicks: 2, usageSummary: summary });
    assert.equal(summary.calls, 6);
    assert.equal(summary.cacheReportedCalls, 4);
  } finally { store.close(); }
});

test("memory summary usage is attached to its own audit row", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-games-summary-usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "game.sqlite");
  const store = new SqliteGameStore(path);
  const engine = fixtureGame({ seed: 1, agents: ["a", "b"].map(id => ({ id, name: id, archetype: "Patient" })) });
  try {
    await runGame(engine, { async generate(_prompt, context) {
      return { reasoning: "Survive", actions: context.tick === 1 ? [{ type: "deposit_survival_fund", amount: 15 }] : [] };
    }, summarize: (p, c) => client('{"summary":"Memory"}').summarize(p, c) }, { store, maxTicks: 10 });
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = db.prepare("SELECT metadata_json FROM model_calls WHERE kind = 'memory_summary'").all();
      assert.equal(rows.length, 2);
      for (const row of rows) assert.equal(JSON.parse(String(row.metadata_json)).inputTokens, 2000);
    } finally { db.close(); }
  } finally { store.close(); }
});
