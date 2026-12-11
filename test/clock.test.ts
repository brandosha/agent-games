import { fixtureGame } from "./fixtures.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { GameEngine, SqliteGameStore, ConsoleMockClient, buildAgentPrompt, inspectPlayerState, runGame,
  type ModelClient } from "../src/index.js";

const scripted: ModelClient = { async generate(_prompt, context) {
  return { reasoning: "Survive", actions: (context.tick - 1) % 10 === 0 ? [{ type: "deposit_survival_fund", amount: context.agentId === "spare" ? 1 : context.agentId === "sam" ? 2 : 3 }] : [] };
} };
const game = () => fixtureGame({ seed: 9, agents: ["alex", "maya", "sam", "spare"].map(id => ({ id, name: id, archetype: "Patient" })) });

test("maxTicks is an inclusive absolute endpoint and repeated or lower targets are no-ops", async () => {
  const engine = game();
  assert.equal((await runGame(engine, scripted, { maxTicks: 5 })).resolvedTicks, 5);
  const snapshot = engine.snapshot();
  for (const maxTicks of [5, 3]) {
    const result = await runGame(engine, { async generate() { throw new Error("Must not query"); } }, { maxTicks });
    assert.equal(result.reason, "tick_limit");
    assert.equal(result.resolvedTicks, 0);
    assert.equal(result.promptsSent, 0);
    assert.deepEqual(engine.snapshot(), snapshot);
  }
  assert.equal((await runGame(engine, scripted, { maxTicks: 7 })).resolvedTicks, 2);
  assert.equal(engine.state.tick, 7);
  assert.equal((await runGame(engine, scripted, { maxTicks: 12 })).resolvedTicks, 5);
  assert.equal(engine.state.tick, 12);
  assert.equal(engine.nextTick, 13);
  assert.deepEqual(engine.state.publicFeed.filter(e => e.type === "auction_closed").map(e => e.tick), [5]);
  assert.deepEqual(engine.state.publicFeed.filter(e => e.type === "fund_revealed").map(e => e.tick), [10]);
  const prompt = buildAgentPrompt("alex", 12, engine.state);
  assert.match(prompt.userPrompt, /END of Tick 15/);
  assert.match(prompt.userPrompt, /END of Tick 20/);
  assert.doesNotMatch(JSON.stringify({ prompt, snapshot: engine.snapshot(), report: inspectPlayerState({ version: 6, engine: engine.snapshot(), pendingTurn: null }, "alex") }), /episode/i);
  await runGame(engine, scripted, { maxTicks: 21 });
  assert.equal(engine.state.tick, 21);
  assert.deepEqual(engine.state.publicFeed.filter(e => e.type === "auction_closed").map(e => e.tick), [5, 15]);
  assert.deepEqual(engine.state.publicFeed.filter(e => e.type === "fund_revealed").map(e => e.tick), [10, 20]);
});

test("a prepared target tick completes once while an earlier target preserves the pending turn", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-games-limit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "game.sqlite");
  let store = new SqliteGameStore(path);
  let engine = game();
  await runGame(engine, scripted, { store, maxTicks: 11 });
  await runGame(engine, new ConsoleMockClient(() => {}), { store, maxTicks: 12 });
  const saved = store.load()!;
  assert.equal(saved.engine.state.tick, 12);
  assert.equal(saved.engine.stage, "prepared");
  store.close();
  store = new SqliteGameStore(path);
  try {
    engine = GameEngine.fromSnapshot(store.load()!.engine);
    const result = await runGame(engine, { async generate() { throw new Error("Must not query"); } }, { store, maxTicks: 11 });
    assert.equal(result.resolvedTicks, 0);
    assert.deepEqual(store.load(), saved);
    const before = engine.state.agents.alex!.walletBalance;
    assert.equal((await runGame(engine, scripted, { store, maxTicks: 12 })).resolvedTicks, 1);
    assert.equal(engine.state.agents.alex!.walletBalance, before);
    assert.equal(store.load()!.engine.stage, "resolved");
    assert.equal(store.load()!.pendingTurn, null);
  } finally { store.close(); }
});

test("CLI does not query or advance a saved game at or past the requested endpoint", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-games-cli-limit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "game.sqlite");
  let store = new SqliteGameStore(path);
  await runGame(game(), scripted, { store, maxTicks: 12 });
  const before = store.load()!;
  store.close();
  const main = fileURLToPath(new URL("../src/main.js", import.meta.url));
  for (const target of [12, 7]) {
    const result = spawnSync(process.execPath, [main, "--mock", "--resume", path, "--max-ticks", String(target)], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /episode/i);
  }
  store = new SqliteGameStore(path, { readOnly: true });
  try { assert.deepEqual(store.load(), before); } finally { store.close(); }
});
