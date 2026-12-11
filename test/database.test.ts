import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { ConsoleMockClient, GameEngine, SqliteGameStore, runGame, type AgentAction, type ModelClient } from "../src/index.js";

function location(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-games-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "game.sqlite");
}
function game(): GameEngine {
  return new GameEngine({ seed: 12345, agents: ["a", "b", "c"].map(id => ({ id, name: id.toUpperCase(), archetype: `Private strategy ${id}` })) });
}
const idle: ModelClient = { async generate() { return { reasoning: "Waiting", actions: [] }; } };
const scripted: ModelClient = { async generate(_prompt, context) {
  const actions: AgentAction[] = [];
  if ((context.tick - 1) % 10 + 1 === 1) actions.push({ type: "deposit_survival_fund", fund: "A", amount: 15 });
  if ((context.tick - 1) % 10 + 1 === 2 && context.agentId === "a") actions.push({ type: "place_bond_bid", amount: 1 });
  if ((context.tick - 1) % 10 + 1 === 3 && context.agentId === "b") actions.push({ type: "send_dm", recipientId: "a", content: `Private tick ${context.tick}` });
  if ((context.tick - 1) % 10 + 1 === 4 && context.agentId === "c") actions.push({ type: "send_public_message", content: "Public message" });
  return { reasoning: `Private reasoning ${context.agentId}`, actions };
} };

test("prepared tick and exact prompt survive closing and reopening without duplicate income", async t => {
  const path = location(t);
  let store = new SqliteGameStore(path);
  const first: string[] = [];
  await runGame(game(), new ConsoleMockClient(text => first.push(text)), { store });
  const before = store.load()!;
  assert.equal(before.engine.stage, "prepared");
  assert.equal(before.engine.state.agents.a!.walletBalance, 26);
  assert.equal(before.pendingTurn!.prompts.length, 3);
  store.close();
  store = new SqliteGameStore(path);
  try {
    const restored = GameEngine.fromSnapshot(store.load()!.engine);
    const after: string[] = [];
    await runGame(restored, new ConsoleMockClient(text => after.push(text)), { store });
    assert.deepEqual(after, first);
    assert.equal(restored.state.agents.a!.walletBalance, 26);
    assert.equal(restored.responseLog.length, 0);
  } finally { store.close(); }
});



test("partial responses and failed model calls persist; resume queries only unanswered agents", async t => {
  const path = location(t);
  let store = new SqliteGameStore(path);
  const completed: string[] = [];
  await assert.rejects(runGame(game(), { async generate(_prompt, context) {
    if (completed.length === 1) throw new Error("Simulated interruption");
    completed.push(context.agentId);
    return { reasoning: "Private saved response", actions: [{ type: "send_public_message", content: "Exactly once" }] };
  } }, { store }), /Simulated interruption/);
  assert.equal(store.load()!.pendingTurn!.prompts.filter(p => p.response !== null).length, 1);
  store.close();
  store = new SqliteGameStore(path);
  try {
    const restored = GameEngine.fromSnapshot(store.load()!.engine);
    const queried: string[] = [];
    const result = await runGame(restored, { async generate(_prompt, context) {
      queried.push(context.agentId);
      return { reasoning: "Continue", actions: [] };
    } }, { store, maxTicks: 1 });
    assert.equal(result.promptsSent, 2);
    assert.ok(!queried.includes(completed[0]!));
    assert.equal(restored.state.publicFeed.filter(e => e.type === "public_message").length, 1);
    assert.equal(restored.state.agents[completed[0]!]!.walletBalance, 24);
    assert.equal(store.load()!.pendingTurn, null);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const calls = db.prepare("SELECT status, response_json, error FROM model_calls").all();
      assert.equal(calls.length, 5); // All three original queries start, then two failed calls retry.
      assert.ok(calls.some(c => c.status === "error" && c.error === "Simulated interruption"));
      assert.ok(calls.some(c => String(c.response_json).includes("Private saved response")));
    } finally { db.close(); }
  } finally { store.close(); }
});

test("resuming every tick matches an uninterrupted run across auction and fund reset boundaries", async t => {
  const expected = game();
  await runGame(expected, scripted, { maxTicks: 12 });
  const path = location(t);
  let engine = game();
  for (let i = 0; i < 12; i++) {
    const store = new SqliteGameStore(path);
    try {
      const saved = store.load();
      if (saved) engine = GameEngine.fromSnapshot(saved.engine);
      await runGame(engine, scripted, { maxTicks: i + 1, store });
    } finally { store.close(); }
  }
  assert.deepEqual(JSON.parse(JSON.stringify(engine.snapshot())), JSON.parse(JSON.stringify(expected.snapshot())));
  assert.match(engine.pendingMemorySummaries.find(job => job.agentId === "a")!.source, /Private tick 3/);
  assert.doesNotMatch(engine.pendingMemorySummaries.find(job => job.agentId === "c")!.source, /Private tick 3/);
  assert.equal(engine.state.tick, 12);
});

test("snapshot restores all private state and generated ID counters", t => {
  const store = new SqliteGameStore(location(t));
  try {
    const engine = game();
    engine.state.agents.a!.walletBalance = 100;
    engine.beginTick();
    engine.resolveTick(new Map([["a", { reasoning: "Secret reasoning", actions: [
      { type: "create_group_chat", roomName: "Secret room", memberIds: ["b"] },
      { type: "create_petition", targetId: "c", reason: "Risk" },
      { type: "place_bond_bid", amount: 3 },
      { type: "transfer_credits", recipientId: "b", amount: 2 },
      { type: "deposit_survival_fund", fund: "A", amount: 15 },
      { type: "send_dm", recipientId: "b", content: "Secret DM" },
      { type: "send_dm", recipientId: "a", content: "Rejected self DM" },
    ] }]]));
    store.save({ version: 4, engine: engine.snapshot(), pendingTurn: null });
    const restored = GameEngine.fromSnapshot(store.load()!.engine);
    assert.deepEqual(JSON.parse(JSON.stringify(restored.snapshot())), JSON.parse(JSON.stringify(engine.snapshot())));
    restored.beginTick();
    restored.resolveTick(new Map([["a", { reasoning: "More", actions: [
      { type: "create_group_chat", roomName: "Another", memberIds: ["b"] },
      { type: "create_petition", targetId: "b", reason: "New petition" },
    ] }]]));
    assert.deepEqual(restored.state.groupChats.map(r => r.id), ["room-1", "room-3"]);
    assert.deepEqual(restored.state.petitions.map(p => p.id), ["petition-2", "petition-4"]);
  } finally { store.close(); }
});

test("a finished saved game resumes without income, model calls, or another tick", async t => {
  const store = new SqliteGameStore(location(t));
  try {
    const engine = game();
    await runGame(engine, idle, { store });
    const before = store.load()!;
    const restored = GameEngine.fromSnapshot(before.engine);
    const result = await runGame(restored, { async generate() { throw new Error("Must not query"); } }, { store });
    assert.equal(result.reason, "game_over");
    assert.equal(result.resolvedTicks, 0);
    assert.equal(result.promptsSent, 0);
    assert.deepEqual(store.load(), before);
  } finally { store.close(); }
});

test("interruption after auction execution replays saved responses once with identical random outcome", async t => {
  const path = location(t);
  let store = new SqliteGameStore(path);
  const engine = game();
  engine.beginTick();
  while (engine.state.tick < 5) { engine.resolveTick(new Map()); engine.beginTick(); }
  await assert.rejects(runGame(engine, { async generate() {
    return { reasoning: "Tie the auction", actions: [{ type: "place_bond_bid", amount: 3 }] };
  } }, { maxTicks: 5, store: {
    load: () => store.load(),
    save(checkpoint, call) {
      if (checkpoint.engine.stage === "resolved") throw new Error("Interrupted before final checkpoint");
      store.save(checkpoint, call);
    },
  } }), /Interrupted before final checkpoint/);
  const expected = engine.snapshot();
  const checkpoint = store.load()!;
  assert.equal(checkpoint.engine.stage, "prepared");
  assert.ok(checkpoint.pendingTurn!.prompts.every(p => p.response !== null));
  store.close();
  store = new SqliteGameStore(path);
  try {
    const restored = GameEngine.fromSnapshot(store.load()!.engine);
    const result = await runGame(restored, { async generate() { throw new Error("Already answered"); } }, { store, maxTicks: 5 });
    assert.equal(result.promptsSent, 0);
    assert.equal(result.resolvedTicks, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(restored.snapshot())), JSON.parse(JSON.stringify(expected)));
    assert.equal(restored.state.publicFeed.filter(e => e.type === "auction_closed").length, 1);
  } finally { store.close(); }
});

test("custom random callbacks must use a seed to support resume", () => {
  assert.throws(() => new GameEngine({ random: () => 0 }).snapshot(), /use the seed option/);
});

test("SQLite rejects stale writers and rolls back checkpoint plus model-call audit atomically", t => {
  const path = location(t);
  const first = new SqliteGameStore(path), second = new SqliteGameStore(path);
  try {
    const checkpoint = { version: 4 as const, engine: game().snapshot(), pendingTurn: null };
    first.save(checkpoint);
    assert.throws(() => second.save(checkpoint), /another process/);
    assert.ok(second.load());
    assert.throws(() => second.save(checkpoint, { id: "bad", kind: "turn", agentId: "a", tick: 1,
      prompt: { systemPrompt: "test", userPrompt: "test" }, status: "invalid" as "pending", response: null, error: null }), /CHECK constraint failed/);
    const db = new DatabaseSync(path, { readOnly: true });
    try { assert.equal(db.prepare("SELECT count(*) AS count FROM checkpoints").get()!.count, 1); }
    finally { db.close(); }
  } finally { second.close(); first.close(); }
});

test("unrelated, unsupported, and malformed databases fail without starting a new game", t => {
  const path = location(t);
  let db = new DatabaseSync(path);
  db.exec("CREATE TABLE unrelated (value TEXT)"); db.close();
  assert.throws(() => new SqliteGameStore(path), /does not belong/);
  rmSync(path);
  const store = new SqliteGameStore(path); store.close();
  db = new DatabaseSync(path);
  db.exec("INSERT INTO checkpoints (payload) VALUES ('{\"version\":99}')"); db.close();
  const corrupt = new SqliteGameStore(path);
  try { assert.throws(() => corrupt.load()); } finally { corrupt.close(); }
  db = new DatabaseSync(path); db.exec("PRAGMA user_version = 99"); db.close();
  assert.throws(() => new SqliteGameStore(path), /Unsupported/);
});

test("unsupported checkpoint and database versions fail without rewriting saves", t => {
  const path = location(t);
  const checkpoint = { version: 4 as const, engine: game().snapshot(), pendingTurn: null };
  let store = new SqliteGameStore(path);
  store.save(checkpoint);
  const current = store.load();
  store.close();
  for (const version of [1, 2, 3]) {
    const unsupported = { ...checkpoint, version, engine: { ...checkpoint.engine, version } };
    const payload = JSON.stringify(unsupported);
    let db = new DatabaseSync(path);
    db.prepare("UPDATE checkpoints SET payload = ?").run(payload);
    db.close();
    store = new SqliteGameStore(path, { readOnly: true });
    try { assert.throws(() => store.load()); } finally { store.close(); }
    db = new DatabaseSync(path, { readOnly: true });
    try { assert.equal(db.prepare("SELECT payload FROM checkpoints").get()!.payload, payload); }
    finally { db.close(); }
  }
  let db = new DatabaseSync(path);
  db.prepare("UPDATE checkpoints SET payload = ?").run(JSON.stringify(checkpoint));
  db.close();
  for (const version of [1, 2]) {
    db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${version}`);
    db.close();
    for (const readOnly of [false, true]) assert.throws(() => new SqliteGameStore(path, { readOnly }), /Unsupported game database version/);
    db = new DatabaseSync(path, { readOnly: true });
    try { assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, version); }
    finally { db.close(); }
  }
  db = new DatabaseSync(path); db.exec("ALTER TABLE model_calls DROP COLUMN metadata_json; PRAGMA user_version = 3"); db.close();
  store = new SqliteGameStore(path);
  try { assert.deepEqual(store.load(), current); } finally { store.close(); }
});

test("invalid model responses are audited and do not resolve or discard the prepared tick", async t => {
  const store = new SqliteGameStore(location(t));
  try {
    await assert.rejects(runGame(game(), { async generate() { return { unexpected: "invalid response" }; } }, { store }));
    const saved = store.load()!;
    assert.equal(saved.engine.stage, "prepared");
    assert.ok(saved.pendingTurn!.prompts.every(p => p.response === null));
    assert.equal(saved.engine.responseLog.length, 0);
    const engine = GameEngine.fromSnapshot(saved.engine);
    assert.equal((await runGame(engine, idle, { store, maxTicks: 1 })).resolvedTicks, 1);
  } finally { store.close(); }
});

test("schema 3 inspection is read-only and schema 4 migration preserves pending turns and audit rows", async t => {
  const path = location(t);
  let store = new SqliteGameStore(path);
  await runGame(game(), new ConsoleMockClient(() => {}), { store });
  const before = store.load();
  store.close();
  let db = new DatabaseSync(path);
  db.exec("ALTER TABLE model_calls DROP COLUMN metadata_json; PRAGMA user_version = 3");
  const checkpointCount = db.prepare("SELECT count(*) AS n FROM checkpoints").get()!.n;
  const callCount = db.prepare("SELECT count(*) AS n FROM model_calls").get()!.n;
  db.close();
  store = new SqliteGameStore(path, { readOnly: true });
  assert.deepEqual(store.load(), before);
  store.close();
  db = new DatabaseSync(path, { readOnly: true });
  assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, 3);
  assert.ok(!db.prepare("PRAGMA table_info(model_calls)").all().some(row => row.name === "metadata_json"));
  db.close();
  store = new SqliteGameStore(path);
  assert.deepEqual(store.load(), before);
  store.close();
  db = new DatabaseSync(path, { readOnly: true });
  assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, 4);
  assert.equal(db.prepare("SELECT count(*) AS n FROM checkpoints").get()!.n, checkpointCount);
  assert.equal(db.prepare("SELECT count(*) AS n FROM model_calls").get()!.n, callCount);
  assert.equal(db.prepare("SELECT metadata_json FROM model_calls LIMIT 1").get()!.metadata_json, null);
  db.close();
  // Reopening an already migrated database is idempotent.
  store = new SqliteGameStore(path);
  assert.deepEqual(store.load(), before);
  store.close();
});

test("CLI creates and resumes the selected file with the same first prompt", t => {
  const path = location(t);
  const main = fileURLToPath(new URL("../src/main.js", import.meta.url));
  const cli = (...args: string[]) => spawnSync(process.execPath, [main, "--mock", ...args], { encoding: "utf8", timeout: 5000 });
  const first = cli("--db", path);
  assert.equal(first.status, 0, first.stderr);
  const resumed = cli("--resume", path);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(resumed.stdout, first.stdout);
  const continued = cli("--db", path);
  assert.equal(continued.status, 0, continued.stderr);
  assert.equal(continued.stdout, first.stdout);
  const missing = join(path, "..", "missing.sqlite");
  assert.equal(cli("--resume", missing).status, 1);
  assert.equal(existsSync(missing), false);
  assert.equal(cli("--db", path, "--resume", path).status, 1);
  assert.equal(cli("--unknown").status, 1);
  assert.equal(cli("--help").status, 0);
});
