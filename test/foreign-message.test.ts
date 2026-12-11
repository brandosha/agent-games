import { fixtureGame } from "./fixtures.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { GameEngine, SqliteGameStore, buildAgentPrompt, buildAgentView, inspectPlayerState, runGame, type ModelClient } from "../src/index.js";

const scripted: ModelClient = { async generate(_prompt, { tick, agentId }) {
  return { reasoning: "Survive", actions: (tick - 1) % 10 === 0 ? [{ type: "deposit_survival_fund", amount: agentId === "spare" ? 1 : agentId === "sam" ? 2 : 3 }] : [] };
} };
const game = (names = ["alex", "maya", "sam"]) => fixtureGame({ seed: 123, agents: names.map(id => ({ id, name: id, archetype: "Patient" })) });
function location(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-games-foreign-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "game.sqlite");
}
function cli(...args: string[]) {
  return spawnSync(process.execPath, [fileURLToPath(new URL("../src/main.js", import.meta.url)), "--mock", ...args], { encoding: "utf8", timeout: 5000 });
}

test("fund resets create no automatic Foreign Messages or wallet leaks", async () => {
  const engine = game(["alex", "maya", "sam", "spare"]);
  await runGame(engine, scripted, { maxTicks: 21 });
  assert.equal(engine.state.tick, 21);
  assert.equal(engine.state.publicFeed.some(e => e.type === "foreign_message"), false);
  assert.doesNotMatch(JSON.stringify(engine.state.publicFeed), /Public leak/);
  assert.doesNotMatch(buildAgentPrompt("alex", 21, engine.state).systemPrompt, /audience shock/i);
});

test("manual messages are free and visible to all survivors without exposing extra private fields", () => {
  const engine = game();
  const before = engine.snapshot();
  assert.equal(engine.injectForeignMessage("A visitor says hello."), 1);
  assert.equal(engine.injectForeignMessage("A second note."), 1);
  assert.deepEqual(engine.state.agents, before.state.agents);
  assert.equal(engine.snapshot().randomState, before.randomState);
  engine.beginTick();
  for (const id of engine.aliveIds) {
    const prompt = buildAgentPrompt(id, 1, engine.state);
    assert.match(prompt.userPrompt, /A visitor says hello/);
    assert.match(prompt.userPrompt, /A second note/);
  }
  assert.deepEqual(engine.state.publicFeed.map(e => e.sequence), [0, 1]);
  assert.throws(() => engine.injectForeignMessage("  "), /must not be empty/);
  engine.resolveTick(new Map());
  engine.beginTick();
  const next = buildAgentView("alex", 2, engine.state);
  assert.equal(next.publicFeed.length, 2);
  assert.equal(next.lastTickResults.publicFeed.length, 0);
});

test("CLI injection persists exact text, resumes once, and does not repeat without the flag", async t => {
  const path = location(t);
  let store = new SqliteGameStore(path);
  await runGame(game(), scripted, { store, maxTicks: 5 });
  store.close();
  const text = 'Foreign visitor: "hello"\nKeep your promises.';
  const first = cli("--resume", path, "--foreign-message", text);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stderr, /Foreign Message queued for Tick 6/);
  assert.match(first.stdout, /Foreign visitor/);
  store = new SqliteGameStore(path);
  const saved = store.load()!;
  store.close();
  const messages = saved.engine.state.publicFeed.filter(e => e.type === "foreign_message");
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.content, text);
  assert.equal(messages[0]!.tick, 6);
  const resumed = cli("--resume", path);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(resumed.stdout, first.stdout);
  store = new SqliteGameStore(path);
  try {
    assert.equal(store.load()!.engine.state.publicFeed.filter(e => e.type === "foreign_message").length, 1);
    assert.equal(store.load()!.engine.state.agents.alex!.walletBalance, saved.engine.state.agents.alex!.walletBalance);
  } finally { store.close(); }
});

test("partially answered ticks defer the message without discarding completed responses", async t => {
  const path = location(t);
  let store = new SqliteGameStore(path);
  let calls = 0;
  await runGame(game(), { async generate() {
    calls++;
    return calls === 1 ? { reasoning: "Already answered", actions: [] } : null;
  } }, { store });
  const completed = store.load()!.pendingTurn!.prompts[0]!.response;
  store.close();
  const injected = cli("--resume", path, "--foreign-message", "DEFERRED_VISITOR_TEXT");
  assert.equal(injected.status, 0, injected.stderr);
  assert.match(injected.stderr, /queued for Tick 2/);
  assert.doesNotMatch(injected.stdout, /DEFERRED_VISITOR_TEXT/);
  store = new SqliteGameStore(path);
  try {
    const saved = store.load()!;
    assert.deepEqual(saved.pendingTurn!.prompts[0]!.response, completed);
    const seen: Array<{ tick: number; visible: boolean }> = [];
    await runGame(GameEngine.fromSnapshot(saved.engine), { async generate(prompt, { tick }) {
      seen.push({ tick, visible: prompt.userPrompt.includes("DEFERRED_VISITOR_TEXT") });
      return { reasoning: "Continue", actions: [] };
    } }, { store, maxTicks: 2 });
    assert.equal(seen.filter(e => e.tick === 1).length, 2);
    assert.ok(seen.filter(e => e.tick === 1).every(e => !e.visible));
    assert.equal(seen.filter(e => e.tick === 2).length, 3);
    assert.ok(seen.filter(e => e.tick === 2).every(e => e.visible));
  } finally { store.close(); }
});

test("an injected message remains queued when the tick limit has already been reached", async t => {
  const path = location(t);
  let store = new SqliteGameStore(path);
  await runGame(game(), scripted, { store, maxTicks: 10 });
  const before = store.load()!;
  store.close();
  const queued = cli("--resume", path, "--max-ticks", "10", "--foreign-message", "NEXT_INTERVAL_NOTE");
  assert.equal(queued.status, 0, queued.stderr);
  assert.equal(queued.stdout, "");
  store = new SqliteGameStore(path);
  try {
    const saved = store.load()!;
    assert.equal(saved.engine.state.tick, 10);
    assert.deepEqual(saved.engine.state.agents, before.engine.state.agents);
    assert.doesNotMatch(JSON.stringify(inspectPlayerState(saved, "alex")), /NEXT_INTERVAL_NOTE/);
  } finally { store.close(); }
  const resumed = cli("--resume", path, "--max-ticks", "11");
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /NEXT_INTERVAL_NOTE/);
});

test("invalid injection flags fail before creating or changing games", async t => {
  const path = location(t);
  assert.equal(cli("--db", path, "--foreign-message", "hello").status, 1);
  assert.equal(existsSync(path), false);
  assert.equal(cli("--resume", path, "--foreign-message", " ").status, 1);
  assert.equal(existsSync(path), false);
  let store = new SqliteGameStore(path);
  await runGame(game(), { async generate() { return { reasoning: "Wait", actions: [] }; } }, { store });
  const saved = store.load()!;
  store.close();
  const finished = cli("--resume", path, "--foreign-message", "Too late");
  assert.equal(finished.status, 1);
  assert.match(finished.stderr, /finished game/);
  const inspect = spawnSync(process.execPath, [fileURLToPath(new URL("../src/main.js", import.meta.url)), "state", "--player", "alex", "--db", path, "--foreign-message", "No writes"], { encoding: "utf8", timeout: 5000 });
  assert.equal(inspect.status, 1);
  store = new SqliteGameStore(path);
  try { assert.deepEqual(store.load(), saved); } finally { store.close(); }
});
