import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { GenerateContentResponse, FinishReason, type GenerateContentParameters } from "@google/genai";
import { GameEngine, GeminiClient, GeminiMemoryJsonSchema, SqliteGameStore, buildAgentPrompt, buildAgentView,
  buildMemorySummaryPrompt, inspectPlayerState, runGame, type AgentAction, type ModelClient } from "../src/index.js";

const names = ["alex", "maya", "sam", "leo", "nina"];
function game(count = 3): GameEngine {
  return new GameEngine({ seed: 1234, agents: names.slice(0, count).map(id => ({ id, name: id, archetype: "Patient" })) });
}
function pathFor(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-games-memory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "game.sqlite");
}
function resolve(engine: GameEngine, actions: Record<string, AgentAction[]> = {}) {
  return engine.resolveTick(new Map(engine.aliveIds.map(id => [id, { reasoning: `PRIVATE_REASON_${id}`, actions: actions[id] ?? [] }])));
}
const turns: ModelClient = { async generate(_prompt, { agentId, tick }) {
  const actions: AgentAction[] = [];
  if ((tick - 1) % 10 === 0) actions.push({ type: "deposit_survival_fund", fund: "A", amount: 15 });
  if (tick === 2 && agentId === "alex") actions.push({ type: "send_dm", recipientId: "maya", content: "PRIVATE_ALLIANCE_NOTE" });
  return { reasoning: `PRIVATE_REASON_${agentId}_TICK_${tick}`, actions };
} };

test("exact outcomes preserve submitted indexes, execution ordering, costs, generated IDs, and rejections", () => {
  const engine = game(); engine.state.agents.alex!.walletBalance = 100; engine.beginTick();
  resolve(engine, { alex: [
    { type: "deposit_survival_fund", fund: "A", amount: 15 },
    { type: "send_public_message", content: "Hello" },
    { type: "create_group_chat", roomName: "Our room", memberIds: ["maya"] },
    { type: "transfer_credits", recipientId: "sam", amount: 3 },
    { type: "place_bond_bid", amount: 4 }, { type: "place_bond_bid", amount: 6 },
    { type: "send_dm", recipientId: "alex", content: "Invalid self message" },
    { type: "create_petition", targetId: "sam", reason: "Risk" },
  ] });
  const history = engine.state.actionHistory.alex!;
  assert.equal(history.length, 8);
  const byIndex = (index: number) => history.find(e => e.actionIndex === index)!;
  assert.equal(byIndex(6).status, "rejected");
  assert.match(byIndex(6).reason!, /yourself/);
  assert.equal(byIndex(6).walletBefore, byIndex(6).walletAfter);
  assert.equal(byIndex(6).creditsSpent, 0);
  assert.equal(byIndex(2).roomId, "room-1");
  assert.equal(byIndex(7).petitionId, "petition-2");
  assert.equal(byIndex(5).creditsSpent, 2);
  assert.equal(byIndex(0).creditsSpent, 15);
  assert.ok(byIndex(1).executionOrder < byIndex(0).executionOrder);
  assert.ok(byIndex(0).executionOrder < byIndex(4).executionOrder);
  assert.equal(engine.state.agents.alex!.walletBalance, 65);
  engine.beginTick();
  const prompt = buildAgentPrompt("alex", 2, engine.state);
  assert.match(prompt.userPrompt, /PRIVATE_REASON_alex/);
  assert.match(prompt.userPrompt, /room-1/);
  assert.match(prompt.userPrompt, /Invalid self message/);
  assert.doesNotMatch(prompt.userPrompt, /PRIVATE_REASON_maya|PRIVATE_REASON_sam/);
  const report = inspectPlayerState({ version: 4, engine: engine.snapshot(), pendingTurn: null }, "alex");
  assert.equal(report.view.actionHistory.length, 8);
  assert.equal(report.view.reasoningHistory[0]!.reasoning, "PRIVATE_REASON_alex");
});

test("late execution rejections are recorded even when the snapshot validation accepted the action", () => {
  const engine = game(5); engine.beginTick();
  resolve(engine, { alex: [{ type: "create_petition", targetId: "nina", reason: "Risk" }] });
  const petitionId = engine.state.petitions[0]!.id;
  engine.beginTick();
  resolve(engine, { maya: [{ type: "sign_petition", petitionId }], sam: [{ type: "sign_petition", petitionId }], leo: [{ type: "sign_petition", petitionId }] });
  const outcome = engine.state.actionHistory.leo![0]!;
  assert.equal(outcome.status, "rejected");
  assert.match(outcome.reason!, /inactive petition/);
  assert.equal(outcome.creditsSpent, 0);
  assert.equal(engine.state.actionHistory.sam![0]!.status, "executed");
  assert.ok(engine.state.privateEvents.alex!.some(e => e.kind === "asset_seizure" && e.creditsDelta > 0));
  assert.ok(engine.state.privateEvents.nina!.some(e => e.kind === "asset_seizure" && e.creditsDelta < 0));
});

test("identical submitted actions retain distinct indexes and actual budget outcomes", () => {
  const engine = game(); engine.state.agents.alex!.walletBalance = 1; engine.beginTick();
  const action: AgentAction = { type: "send_public_message", content: "Same message" };
  resolve(engine, { alex: [action, action] });
  const records = engine.state.actionHistory.alex!;
  assert.equal(records.length, 2);
  assert.equal(records.find(e => e.actionIndex === 0)!.status, "executed");
  assert.equal(records.find(e => e.actionIndex === 0)!.creditsSpent, 2);
  assert.equal(records.find(e => e.actionIndex === 1)!.status, "rejected");
  assert.equal(records.find(e => e.actionIndex === 1)!.creditsSpent, 0);
  assert.equal(engine.state.publicFeed.filter(e => e.type === "public_message").length, 1);
});

test("private auction results, refunds, and Bond maturity are visible only to their owner", () => {
  const engine = game(); engine.beginTick();
  resolve(engine, { alex: [{ type: "place_bond_bid", amount: 2 }, { type: "deposit_survival_fund", fund: "A", amount: 15 }],
    maya: [{ type: "place_bond_bid", amount: 1 }, { type: "deposit_survival_fund", fund: "A", amount: 15 }],
    sam: [{ type: "deposit_survival_fund", fund: "A", amount: 15 }] });
  while (engine.state.tick < 10) { engine.beginTick(); resolve(engine); }
  engine.beginTick();
  assert.ok(engine.state.privateEvents.alex!.some(e => e.kind === "auction_won"));
  assert.ok(engine.state.privateEvents.alex!.some(e => e.kind === "bond_matured" && e.creditsDelta === 100));
  assert.ok(engine.state.privateEvents.maya!.some(e => e.kind === "auction_refund" && e.creditsDelta === 1));
  assert.doesNotMatch(JSON.stringify(buildAgentView("sam", 11, engine.state).privateEvents), /auction_won|auction_refund|bond_matured/);
});

test("every ten ticks summaries replace memory using only the player's private view and prior summary", async () => {
  const engine = game();
  const seen: Array<{ agentId: string; tick: number; prompt: string }> = [];
  const client: ModelClient = { ...turns, async summarize(prompt, { agentId, tick }) {
    seen.push({ agentId, tick, prompt: prompt.userPrompt });
    assert.match(prompt.userPrompt, new RegExp(`PRIVATE_REASON_${agentId}_TICK_${tick}`));
    for (const other of names.filter(id => id !== agentId)) assert.doesNotMatch(prompt.userPrompt, new RegExp(`PRIVATE_REASON_${other}_TICK`));
    if (agentId === "sam") assert.doesNotMatch(prompt.userPrompt, /PRIVATE_ALLIANCE_NOTE/);
    if (tick === 20) assert.match(prompt.userPrompt, new RegExp(`SUMMARY_${agentId}_10`));
    return { summary: `SUMMARY_${agentId}_${tick}` };
  } };
  const first = await runGame(engine, client, { maxTicks: 10 });
  assert.equal(first.summariesGenerated, 3);
  assert.equal(engine.pendingMemorySummaries.length, 0);
  assert.equal(engine.state.agents.alex!.memoryThroughTick, 10);
  assert.equal(engine.state.agents.alex!.memorySummary, "SUMMARY_alex_10");
  await runGame(engine, client, { maxTicks: 11 });
  const after = buildAgentPrompt("alex", 11, engine.state);
  assert.match(after.userPrompt, /SUMMARY_alex_10/);
  assert.match(after.userPrompt, /PRIVATE_REASON_alex_TICK_10/);
  assert.doesNotMatch(after.userPrompt, /PRIVATE_REASON_alex_TICK_1"/);
  const second = await runGame(engine, client, { maxTicks: 20 });
  assert.equal(second.summariesGenerated, 3);
  assert.equal(engine.state.agents.alex!.memorySummary, "SUMMARY_alex_20");
  assert.equal(seen.length, 6);
  assert.equal(engine.state.actionHistory.alex!.filter(e => e.action.type === "deposit_survival_fund").length, 2);
});

test("summary failure preserves the resolved tick and resumes only unfinished summary jobs", async t => {
  const path = pathFor(t); let store = new SqliteGameStore(path);
  const engine = game(); const completed: string[] = [];
  await assert.rejects(runGame(engine, { ...turns, async summarize(_prompt, { agentId }) {
    if (completed.length === 1) throw new Error("Summary interruption");
    completed.push(agentId);
    return { summary: `Saved memory for ${agentId}` };
  } }, { store, maxTicks: 10 }), /Summary interruption/);
  const before = store.load()!;
  assert.equal(before.engine.stage, "resolved");
  assert.equal(before.engine.state.tick, 10);
  assert.equal(before.engine.pendingMemorySummaries.length, 2);
  assert.equal(before.engine.state.agents[completed[0]!]!.memoryThroughTick, 10);
  store.close(); store = new SqliteGameStore(path);
  try {
    const restored = GameEngine.fromSnapshot(store.load()!.engine);
    const summaries: string[] = [];
    const result = await runGame(restored, { async generate() { throw new Error("No turn should repeat"); },
      async summarize(_prompt, { agentId }) { summaries.push(agentId); return { summary: `Recovered ${agentId}` }; },
    }, { store, maxTicks: 10 });
    assert.equal(result.resolvedTicks, 0);
    assert.equal(result.summariesGenerated, 2);
    assert.ok(!summaries.includes(completed[0]!));
    assert.equal(restored.pendingMemorySummaries.length, 0);
    assert.equal(restored.state.agents.alex!.walletBalance, before.engine.state.agents.alex!.walletBalance);
    assert.deepEqual(restored.state.actionHistory, before.engine.state.actionHistory);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = db.prepare("SELECT status, response_json FROM model_calls WHERE kind = 'memory_summary'").all();
      assert.equal(rows.filter(row => row.status === "completed").length, 3);
      assert.equal(rows.filter(row => row.status === "error").length, 1);
    } finally { db.close(); }
  } finally { store.close(); }
});

test("invalid or oversized summaries leave old memory intact and detailed history available", async () => {
  for (const raw of [{ summary: "" }, { summary: "x".repeat(6001) }, { wrong: "field" }, null]) {
    const engine = game(); engine.state.agents.alex!.memorySummary = "Existing memory";
    await assert.rejects(runGame(engine, { ...turns, async summarize() { return raw; } }, { maxTicks: 10 }));
    assert.equal(engine.state.agents.alex!.memorySummary, "Existing memory");
    assert.equal(engine.state.agents.alex!.memoryThroughTick, 0);
    assert.equal(engine.pendingMemorySummaries.length, 3);
    assert.ok(engine.state.actionHistory.alex!.length > 0);
    assert.equal(engine.state.tick, 10);
  }
});

test("eliminated players receive a final private summary and cannot see subsequent reasoning", async () => {
  const engine = game();
  const result = await runGame(engine, { async generate(_prompt, { agentId, tick }) {
    return { reasoning: `PRIVATE_${agentId}`, actions: agentId !== "sam" && tick === 1 ? [{ type: "deposit_survival_fund", fund: "A", amount: 15 }] : [] };
  }, async summarize(prompt, { agentId }) {
    if (agentId === "sam") assert.match(prompt.userPrompt, /"playerStatus":"ELIMINATED"/);
    return { summary: `Final observed memory ${agentId}` };
  } }, { maxTicks: 10 });
  assert.equal(result.summariesGenerated, 3);
  assert.equal(engine.state.agents.sam!.memoryThroughTick, 10);
  await runGame(engine, turns, { maxTicks: 11 });
  const report = inspectPlayerState({ version: 4, engine: engine.snapshot(), pendingTurn: null }, "sam");
  assert.equal(report.view.self.memorySummary, "Final observed memory sam");
  assert.ok(report.view.reasoningHistory.every(e => e.tick <= 10));
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_REASON_alex_TICK_11/);
});

test("Gemini summary requests use the summary schema and selected thinking level without returning actions", async () => {
  let request: GenerateContentParameters | undefined;
  const client = new GeminiClient({ apiKey: "test-key", model: "test-model", thinkingLevel: "minimal", generateContent: async params => {
    request = params;
    return Object.assign(new GenerateContentResponse(), { candidates: [{ finishReason: FinishReason.STOP,
      content: { parts: [{ text: JSON.stringify({ summary: "Remember the alliance and verified transfers." }) }] } }] });
  } });
  const prompt = buildMemorySummaryPrompt({ agentId: "alex", throughTick: 10, source: "Player-only data" }, "Previous memory");
  const result = await client.summarize(prompt, { agentId: "alex", tick: 10 });
  assert.deepEqual(result, { summary: "Remember the alliance and verified transfers." });
  assert.deepEqual(request!.config!.responseJsonSchema, GeminiMemoryJsonSchema);
  assert.equal(request!.config!.thinkingConfig!.thinkingLevel, "MINIMAL");
  assert.equal(request!.config!.maxOutputTokens, 8192);
  assert.match(prompt.userPrompt, /Previous memory/);
  assert.doesNotMatch(JSON.stringify(GeminiMemoryJsonSchema), /actions/);
});

test("the Gemini adapter automatically switches from turns to memory summaries at the tick limit", async t => {
  const store = new SqliteGameStore(pathFor(t));
  let turnCalls = 0, summaryCalls = 0;
  const client = new GeminiClient({ apiKey: "test-key", model: "test-model", generateContent: async params => {
    const isSummary = params.config!.responseJsonSchema === GeminiMemoryJsonSchema;
    if (isSummary) summaryCalls++; else turnCalls++;
    const tick = Number(/^Tick: (\d+)/m.exec(String(params.contents))?.[1]);
    const output = isSummary ? { summary: "Compressed private memory from Gemini" }
      : { reasoning: "Private explanation", actions: tick === 1 ? [{ type: "deposit_survival_fund", fund: "A", amount: 15 }] : [] };
    return Object.assign(new GenerateContentResponse(), { candidates: [{ finishReason: FinishReason.STOP, content: { parts: [{ text: JSON.stringify(output) }] } }] });
  } });
  try {
    const result = await runGame(game(), client, { store, maxTicks: 10 });
    assert.equal(turnCalls, 30);
    assert.equal(summaryCalls, 3);
    assert.equal(result.summariesGenerated, 3);
    const saved = store.load()!;
    assert.equal(saved.engine.state.agents.alex!.memorySummary, "Compressed private memory from Gemini");
    assert.deepEqual(inspectPlayerState(saved, "alex").pendingMemorySummaryTicks, []);
    assert.equal(saved.engine.pendingMemorySummaries.length, 0);
  } finally { store.close(); }
});
