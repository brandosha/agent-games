import { fixtureGame } from "./fixtures.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GameEngine, ModelUsageSummary, SqliteGameStore, runGame, type AgentResponse, type ModelClient } from "../src/index.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "agent-games-concurrent-"));
  const path = join(dir, "game.sqlite");
  const store = new SqliteGameStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const create = () => fixtureGame({ seed: 123, agents: ["a", "b", "c"].map(id => ({ id, name: id, archetype: "Patient" })) });
  return { path, store, engine: create(), create };
}
const answer = (id: string): AgentResponse => ({ reasoning: `Reasoning ${id}`,
  actions: [{ type: "send_public_message", content: `Hello ${id}` }] });
const survive: ModelClient = { async generate(_prompt, { tick, agentId }) {
  return { reasoning: "Survive", actions: tick % 10 === 1 ? [{ type: "deposit_survival_fund", amount: agentId === "c" ? 14 : 15 }] : [] };
} };

test("all players start together, successes checkpoint as they arrive, and resolution retains shuffled order", { timeout: 3000 }, async t => {
  const { path, store, engine, create } = setup(t);
  const gates = new Map<string, ReturnType<typeof deferred<AgentResponse>>>();
  const started = deferred<void>();
  const usage = new ModelUsageSummary();
  const run = runGame(engine, { async generate(prompt, context) {
    assert.match(prompt.userPrompt, /Liquid balance: 26 Credits/);
    assert.equal(engine.state.publicFeed.length, 0);
    const gate = deferred<AgentResponse>();
    gates.set(context.agentId, gate);
    if (gates.size === 3) started.resolve();
    const response = await gate.promise;
    context.reportMetadata?.({ model: context.agentId, elapsedMs: 1, inputTokens: 100, cachedInputTokens: 50 });
    return response;
  } }, { store, maxTicks: 1, usageSummary: usage });
  await started.promise;
  const order = store.load()!.pendingTurn!.order;
  assert.equal(order.length, 3);
  assert.equal(store.load()!.pendingTurn!.prompts.filter(p => p.response !== null).length, 0);
  gates.get(order[2]!)!.resolve(answer(order[2]!));
  await nextTurn();
  assert.equal(store.load()!.pendingTurn!.prompts.filter(p => p.response !== null).length, 1);
  gates.get(order[1]!)!.resolve(answer(order[1]!));
  await nextTurn();
  assert.equal(store.load()!.pendingTurn!.prompts.filter(p => p.response !== null).length, 2);
  assert.equal(engine.state.publicFeed.length, 0);
  gates.get(order[0]!)!.resolve(answer(order[0]!));
  assert.equal((await run).promptsSent, 3);
  const expected = create();
  expected.beginTick();
  assert.deepEqual(expected.shuffledAgentIds(), order);
  expected.resolveTick(new Map(order.map(id => [id, answer(id)])), order);
  assert.deepEqual(engine.snapshot(), expected.snapshot());
  assert.equal(usage.calls, 3);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    for (const row of db.prepare("SELECT agent_id, metadata_json, status FROM model_calls").all()) {
      assert.equal(row.status, "completed");
      assert.equal(JSON.parse(String(row.metadata_json)).model, row.agent_id);
    }
  } finally { db.close(); }
});

test("a failed query waits for late successes and resume retries only the failed player", { timeout: 3000 }, async t => {
  const { path, store, engine } = setup(t);
  const gates = new Map<string, ReturnType<typeof deferred<AgentResponse>>>();
  const started = deferred<void>();
  const run = runGame(engine, { async generate(_prompt, { agentId }) {
    const gate = deferred<AgentResponse>();
    gates.set(agentId, gate);
    if (gates.size === 3) started.resolve();
    return gate.promise;
  } }, { store, maxTicks: 1 });
  let settled = false;
  void run.then(() => { settled = true; }, () => { settled = true; });
  await started.promise;
  gates.get("a")!.reject(new Error("Temporary failure"));
  await nextTurn();
  assert.equal(settled, false);
  assert.equal(engine.state.publicFeed.length, 0);
  gates.get("c")!.resolve(answer("c"));
  await nextTurn();
  assert.equal(store.load()!.pendingTurn!.prompts.filter(p => p.response !== null).length, 1);
  gates.get("b")!.resolve(answer("b"));
  await assert.rejects(run, /Temporary failure/);
  assert.equal(store.load()!.pendingTurn!.prompts.filter(p => p.response !== null).length, 2);
  assert.equal(engine.state.publicFeed.length, 0);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM model_calls WHERE status = 'pending'").get()!.n, 0);
  } finally { db.close(); }
  const retried: string[] = [];
  await runGame(GameEngine.fromSnapshot(store.load()!.engine), { async generate(_prompt, { agentId }) {
    retried.push(agentId);
    return answer(agentId);
  } }, { store, maxTicks: 1 });
  assert.deepEqual(retried, ["a"]);
  assert.equal(store.load()!.engine.state.publicFeed.length, 3);
});

test("a stop waits for other in-flight responses and leaves the tick unresolved", { timeout: 3000 }, async t => {
  const { store, engine } = setup(t);
  const gates = new Map<string, ReturnType<typeof deferred<AgentResponse | null>>>();
  const started = deferred<void>();
  const run = runGame(engine, { async generate(_prompt, { agentId }) {
    const gate = deferred<AgentResponse | null>();
    gates.set(agentId, gate);
    if (gates.size === 3) started.resolve();
    return gate.promise;
  } }, { store, maxTicks: 1 });
  let settled = false;
  void run.then(() => { settled = true; });
  await started.promise;
  gates.get("a")!.resolve(null);
  gates.get("b")!.resolve(answer("b"));
  await nextTurn();
  assert.equal(settled, false);
  gates.get("c")!.resolve(answer("c"));
  assert.equal((await run).reason, "client_stopped");
  assert.equal(engine.state.publicFeed.length, 0);
  assert.equal(store.load()!.pendingTurn!.prompts.filter(p => p.response !== null).length, 2);
});

test("invalid output blocks resolution while valid concurrent responses remain saved", async t => {
  const { store, engine } = setup(t);
  await assert.rejects(runGame(engine, { async generate(_prompt, { agentId }) {
    return agentId === "b" ? { invalid: true } : answer(agentId);
  } }, { store, maxTicks: 1 }));
  const pending = store.load()!.pendingTurn!;
  assert.equal(pending.prompts.find(p => p.agentId === "b")!.response, null);
  assert.equal(pending.prompts.filter(p => p.response !== null).length, 2);
  assert.equal(engine.state.publicFeed.length, 0);
});

test("summaries launch together and independently checkpoint out-of-order completion", { timeout: 3000 }, async t => {
  const { store, engine, path } = setup(t);
  await runGame(engine, survive, { store, maxTicks: 10 });
  const gates = new Map<string, ReturnType<typeof deferred<{ summary: string }>>>();
  const started = deferred<void>();
  const usage = new ModelUsageSummary();
  const run = runGame(engine, { async generate() { throw new Error("No turn should run"); },
    async summarize(_prompt, context) {
      const gate = deferred<{ summary: string }>();
      gates.set(context.agentId, gate);
      if (gates.size === 3) started.resolve();
      const response = await gate.promise;
      context.reportMetadata?.({ model: context.agentId, elapsedMs: 1, inputTokens: 200, cachedInputTokens: 100 });
      return response;
    } }, { store, maxTicks: 10, usageSummary: usage });
  await started.promise;
  gates.get("c")!.resolve({ summary: "Memory c" });
  await nextTurn();
  const partial = store.load()!;
  assert.equal(partial.engine.state.agents.c!.memorySummary, "Memory c");
  assert.equal(partial.engine.state.agents.a!.memoryThroughTick, 0);
  assert.equal(partial.engine.pendingMemorySummaries.length, 2);
  gates.get("b")!.resolve({ summary: "Memory b" });
  gates.get("a")!.resolve({ summary: "Memory a" });
  const result = await run;
  assert.equal(result.summariesGenerated, 3);
  assert.equal(result.resolvedTicks, 0);
  assert.equal(engine.state.tick, 10);
  assert.equal(engine.pendingMemorySummaries.length, 0);
  assert.equal(usage.calls, 3);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare("SELECT agent_id, metadata_json FROM model_calls WHERE kind = 'memory_summary'").all();
    assert.equal(rows.length, 3);
    for (const row of rows) assert.equal(JSON.parse(String(row.metadata_json)).model, row.agent_id);
  } finally { db.close(); }
});

test("failed summary waits for late successes and resume retries only unfinished jobs", { timeout: 3000 }, async t => {
  const { store, engine } = setup(t);
  await runGame(engine, survive, { store, maxTicks: 10 });
  const gates = new Map<string, ReturnType<typeof deferred<{ summary: string }>>>();
  const started = deferred<void>();
  const run = runGame(engine, { ...survive, async summarize(_prompt, { agentId }) {
    const gate = deferred<{ summary: string }>();
    gates.set(agentId, gate);
    if (gates.size === 3) started.resolve();
    return gate.promise;
  } }, { store, maxTicks: 11 });
  let settled = false;
  void run.then(() => { settled = true; }, () => { settled = true; });
  await started.promise;
  gates.get("b")!.reject(new Error("Summary unavailable"));
  await nextTurn();
  assert.equal(settled, false);
  assert.equal(engine.state.tick, 10);
  gates.get("c")!.resolve({ summary: "Saved c" });
  gates.get("a")!.resolve({ summary: "Saved a" });
  await assert.rejects(run, /Summary unavailable/);
  assert.equal(engine.state.tick, 10);
  assert.deepEqual(engine.pendingMemorySummaries.map(job => job.agentId), ["b"]);
  const retried: string[] = [];
  await runGame(GameEngine.fromSnapshot(store.load()!.engine), {
    async generate() { throw new Error("No turn should repeat"); },
    async summarize(_prompt, { agentId }) { retried.push(agentId); return { summary: "Recovered b" }; },
  }, { store, maxTicks: 10 });
  assert.deepEqual(retried, ["b"]);
  assert.equal(store.load()!.engine.pendingMemorySummaries.length, 0);
});

test("backlogged intervals preserve per-player memory order and obey the tick limit", async t => {
  const { store, engine } = setup(t);
  await runGame(engine, survive, { store, maxTicks: 20 });
  assert.equal(engine.pendingMemorySummaries.length, 5);
  const laterJob = engine.pendingMemorySummaries.find(job => job.agentId === "a" && job.throughTick === 20)!;
  const firstJob = engine.pendingMemorySummaries.find(job => job.agentId === "a" && job.throughTick === 10)!;
  assert.throws(() => engine.completeMemorySummary(laterJob, { summary: "Too early" }), /Older memory/);
  assert.throws(() => engine.completeMemorySummary({ ...firstJob, source: "wrong source" }, { summary: "Wrong" }), /not pending/);
  const seen: string[] = [];
  const client: ModelClient = { async generate() { throw new Error("No turn should repeat"); },
    async summarize(prompt, { agentId, tick }) {
      if (tick === 20) assert.match(prompt.userPrompt, new RegExp(`Memory ${agentId} 10`));
      seen.push(`${agentId}:${tick}`);
      return { summary: `Memory ${agentId} ${tick}` };
    } };
  await runGame(engine, client, { store, maxTicks: 10 });
  assert.equal(seen.length, 3);
  assert.ok(seen.every(key => key.endsWith(":10")));
  assert.equal(engine.pendingMemorySummaries.length, 2);
  assert.throws(() => engine.completeMemorySummary(firstJob, { summary: "Duplicate" }), /not pending/);
  await runGame(engine, client, { store, maxTicks: 20 });
  assert.equal(seen.length, 5);
  assert.equal(engine.pendingMemorySummaries.length, 0);
  for (const agent of Object.values(engine.state.agents)) assert.equal(agent.memorySummary, `Memory ${agent.id} ${agent.id === "c" ? 10 : 20}`);
});
