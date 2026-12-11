import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GameEngine, SqliteGameStore, inspectPlayerState, type GameCheckpoint } from "../src/index.js";

function game(): GameEngine {
  return new GameEngine({ seed: 1, agents: ["alex", "maya", "sam"].map(id => ({ id, name: id, archetype: `Private strategy ${id}` })) });
}
const checkpoint = (engine: GameEngine): GameCheckpoint => ({ version: 4, engine: engine.snapshot(), pendingTurn: null });

test("inspection includes completed tick events and feedback while excluding other players' private data", () => {
  const engine = game(); engine.beginTick();
  engine.resolveTick(new Map([
    ["alex", { reasoning: "Own prior strategy", actions: [
      { type: "send_public_message", content: "Public hello" },
      { type: "send_dm", recipientId: "maya", content: "Visible DM" },
      { type: "transfer_credits", recipientId: "maya", amount: 1 },
      { type: "send_dm", recipientId: "alex", content: "Rejected self message" },
    ] }],
    ["maya", { reasoning: "SECRET_MAYA_REASONING", actions: [
      { type: "send_dm", recipientId: "sam", content: "SECRET_DM" },
      { type: "create_group_chat", roomName: "SECRET_ROOM", memberIds: ["sam"] },
      { type: "place_bond_bid", amount: 2 },
    ] }],
  ]));
  const saved = checkpoint(engine);
  const before = structuredClone(saved);
  const report = inspectPlayerState(saved, "alex");
  assert.equal(report.stage, "resolved");
  assert.equal(report.view.self.walletBalance, 22);
  assert.equal(report.view.publicFeed.length, 1);
  assert.equal(report.view.privateDms[0]!.content, "Visible DM");
  assert.equal(report.view.ownTransactions.length, 1);
  assert.equal(report.view.lastTickResults.rejectedActions.length, 1);
  assert.equal(report.view.lastTickResults.publicFeed.length, 1);
  assert.doesNotMatch(JSON.stringify(report), /SECRET_|Private strategy maya|Private strategy sam/);
  assert.deepEqual(saved, before);
});

test("ready and prepared snapshots are inspected without crediting income or resolving a turn", () => {
  const engine = game();
  assert.equal(inspectPlayerState(checkpoint(engine), "alex").view.self.walletBalance, 25);
  engine.beginTick();
  const saved = checkpoint(engine);
  const report = inspectPlayerState(saved, "alex");
  assert.equal(report.stage, "prepared");
  assert.equal(report.view.self.walletBalance, 26);
  assert.equal(report.view.clock.tick, 1);
  assert.equal(saved.engine.stage, "prepared");
  assert.throws(() => inspectPlayerState(saved, "unknown"), /Unknown player ID.*Available IDs: alex, maya, sam/);
});

test("eliminated players' perspectives freeze at elimination, including the roster and group messages", () => {
  const engine = game(); engine.beginTick();
  engine.resolveTick(new Map([
    ["alex", { reasoning: "Survive", actions: [
      { type: "create_group_chat", roomName: "Old room", memberIds: ["maya", "sam"] },
      { type: "deposit_survival_fund", fund: "A", amount: 15 },
    ] }],
    ["maya", { reasoning: "Survive", actions: [{ type: "deposit_survival_fund", fund: "A", amount: 15 }] }],
  ]));
  for (let tick = 2; tick <= 10; tick++) { engine.beginTick(); engine.resolveTick(new Map()); }
  assert.equal(engine.state.agents.sam!.status, "ELIMINATED");
  engine.beginTick();
  engine.resolveTick(new Map([["alex", { reasoning: "Next fund interval", actions: [
    { type: "send_group_message", roomId: engine.state.groupChats[0]!.id, content: "LATER_SECRET" },
    { type: "send_public_message", content: "LATER_PUBLIC" },
    { type: "deposit_survival_fund", fund: "A", amount: 5 },
  ] }]]));
  for (let tick = 2; tick <= 10; tick++) {
    engine.beginTick();
    engine.resolveTick(tick === 10 ? new Map([["alex", { reasoning: "Complete payment", actions: [{ type: "deposit_survival_fund", fund: "A", amount: 10 }] }]]) : new Map());
  }
  assert.equal(engine.state.agents.maya!.status, "ELIMINATED");
  const report = inspectPlayerState(checkpoint(engine), "sam");
  assert.deepEqual(report.eliminatedAt, { tick: 10 });
  assert.equal(report.stage, "eliminated");
  assert.equal(report.player.status, "ELIMINATED");
  assert.equal(report.view.clock.tick, 10);
  assert.deepEqual(report.view.clock.aliveIds, ["alex", "maya"]);
  assert.deepEqual(report.view.clock.eliminatedIds, ["sam"]);
  assert.equal(report.view.publicFeed.at(-1)!.type, "funds_revealed");
  assert.doesNotMatch(JSON.stringify(report), /LATER_SECRET|LATER_PUBLIC|Public leak/);
});

test("state CLI prints filtered JSON without API configuration or changes to the database", t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-games-inspect-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "game.sqlite");
  const store = new SqliteGameStore(path);
  const engine = game(); engine.beginTick();
  engine.resolveTick(new Map([["maya", { reasoning: "SECRET_REASONING", actions: [
    { type: "send_dm", recipientId: "sam", content: "SECRET_DM" },
  ] }]]));
  store.save(checkpoint(engine)); store.close();
  const before = readFileSync(path);
  const main = fileURLToPath(new URL("../src/main.js", import.meta.url));
  const cli = (...args: string[]) => spawnSync(process.execPath, [main, ...args], { encoding: "utf8", cwd: dir, timeout: 5000,
    env: { ...process.env, GEMINI_API_KEY: "", GOOGLE_API_KEY: "", GEMINI_THINKING_LEVEL: "invalid" } });
  const result = cli("state", "--player", "alex", "--db", path);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout) as ReturnType<typeof inspectPlayerState>;
  assert.equal(report.player.id, "alex");
  assert.equal(report.view.self.walletBalance, 26);
  assert.equal(report.stage, "resolved");
  assert.doesNotMatch(result.stdout, /SECRET_/);
  assert.deepEqual(readFileSync(path), before);
  assert.equal(cli("state", "--player", "sam", "--resume", path).status, 0);
  assert.equal(cli("state", "--db", path).status, 1);
  assert.equal(cli("state", "--player", "unknown", "--db", path).status, 1);
  assert.equal(cli("state", "--player", "alex", "--mock", "--db", path).status, 1);
  assert.equal(cli("--player", "alex", "--db", path).status, 1);
  assert.equal(cli("unknown-command").status, 1);
  const missing = join(dir, "missing.sqlite");
  assert.equal(cli("state", "--player", "alex", "--db", missing).status, 1);
  assert.equal(existsSync(missing), false);
  assert.deepEqual(readFileSync(path), before);
});

test("read-only stores reject saves and empty saved games cannot be inspected", t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-games-readonly-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "empty.sqlite");
  new SqliteGameStore(path).close();
  const store = new SqliteGameStore(path, { readOnly: true });
  try {
    assert.equal(store.load(), null);
    assert.throws(() => store.save(checkpoint(game())), /read-only/);
  } finally { store.close(); }
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../src/main.js", import.meta.url)), "state", "--player", "alex", "--db", path], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /database has no saved game/);
  assert.equal(result.stdout, "");
});
