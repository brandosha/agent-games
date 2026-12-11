import { fixtureGame } from "./fixtures.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConsoleMockClient, GameEngine, buildAgentPrompt, runGame } from "../src/index.js";
import type { AgentAction, AgentResponse } from "../src/index.js";

function game(count = 3, random: () => number = () => 0): GameEngine {
  return fixtureGame({ agents: Array.from({ length: count }, (_, i) => ({ id: String(i), name: `Agent ${i}`, archetype: "Patient" })), random });
}
function resolve(engine: GameEngine, actions: Record<string, AgentAction[]> = {}) {
  return engine.resolveTick(new Map(Object.entries(actions).map(([id, list]) => [id, { reasoning: "Private strategy", actions: list }])));
}
function advanceTo(engine: GameEngine, tick: number): void {
  while (engine.state.tick < tick) { resolve(engine); engine.beginTick(); }
}

test("initialization, income, and tick guards prevent duplicate execution", () => {
  const engine = fixtureGame();
  assert.equal(engine.aliveIds.length, 10);
  assert.ok(Object.values(engine.state.agents).every(a => a.walletBalance === 25));
  assert.throws(() => resolve(engine), /Prepare/);
  engine.beginTick();
  assert.ok(Object.values(engine.state.agents).every(a => a.walletBalance === 26));
  assert.throws(() => engine.beginTick(), /already prepared/);
  resolve(engine);
  assert.throws(() => resolve(engine), /Prepare/);
  engine.beginTick();
  assert.equal(engine.state.tick, 2);
  assert.equal(engine.state.agents.alex!.walletBalance, 27);
});

test("free speech and rooms preserve balances while transfers route credits and messages stay private", () => {
  const engine = game(); engine.beginTick();
  resolve(engine, { "0": [
    { type: "send_public_message", content: "public" },
    { type: "send_dm", recipientId: "1", content: "SECRET_DM" },
    { type: "transfer_credits", recipientId: "1", amount: 3 },
    { type: "create_group_chat", roomName: "SECRET_ROOM", memberIds: ["1"] },
  ] });
  assert.equal(engine.state.agents["0"]!.walletBalance, 23);
  assert.equal(engine.state.agents["1"]!.walletBalance, 29);
  const roomId = engine.state.groupChats[0]!.id;
  engine.beginTick();
  resolve(engine, { "0": [{ type: "send_group_message", roomId, content: "SECRET_GROUP" }] });
  assert.equal(engine.state.agents["0"]!.walletBalance, 24);
  engine.beginTick();
  assert.match(buildAgentPrompt("1", 3, engine.state).userPrompt, /SECRET_DM/);
  assert.match(buildAgentPrompt("1", 3, engine.state).userPrompt, /SECRET_GROUP/);
  assert.doesNotMatch(buildAgentPrompt("2", 3, engine.state).userPrompt, /SECRET_/);
});

test("zero-balance agents can use every communication channel and create groups of any size", () => {
  const engine = game(5); engine.beginTick();
  engine.state.agents["0"]!.walletBalance = 0;
  const results = resolve(engine, { "0": [
    { type: "send_public_message", content: "Free public message" },
    { type: "send_dm", recipientId: "1", content: "Free DM" },
    { type: "create_group_chat", roomName: "Small group", memberIds: ["1"] },
    { type: "create_group_chat", roomName: "Everyone", memberIds: ["1", "2", "3", "4"] },
    { type: "deposit_survival_fund", amount: 1 },
    { type: "transfer_credits", recipientId: "1", amount: 1 },
    { type: "place_bond_bid", amount: 1 },
  ] });
  assert.equal(results.get("0")!.validActions.length, 4);
  assert.equal(results.get("0")!.rejectedActions.length, 3);
  assert.equal(engine.state.agents["0"]!.walletBalance, 0);
  assert.equal(engine.state.publicFeed.length, 1);
  assert.equal(engine.state.directMessages.length, 1);
  assert.deepEqual(engine.state.groupChats.map(room => room.memberIds.length), [2, 5]);
  assert.ok(engine.state.actionHistory["0"]!.every(outcome => outcome.creditsSpent === 0));

  const roomId = engine.state.groupChats[1]!.id;
  engine.beginTick();
  engine.state.agents["0"]!.walletBalance = 0;
  const next = resolve(engine, { "0": [
    { type: "send_group_message", roomId, content: "Free with an empty wallet" },
  ] });
  assert.equal(next.get("0")!.rejectedActions.length, 0);
  assert.equal(engine.state.agents["0"]!.walletBalance, 0);
  assert.equal(engine.state.groupChats[1]!.messages.length, 1);
  const message = engine.state.actionHistory["0"]!.find(outcome => outcome.action.type === "send_group_message")!;
  assert.equal(message.creditsSpent, 0);
  assert.equal(message.walletBefore, message.walletAfter);
});

test("auction burns winning escrow, refunds losers, and favors earliest current bid", () => {
  const engine = game(); engine.beginTick();
  resolve(engine, { "0": [{ type: "place_bond_bid", amount: 5 }] });
  engine.beginTick();
  resolve(engine, { "1": [{ type: "place_bond_bid", amount: 5 }] });
  engine.beginTick(); advanceTo(engine, 5); resolve(engine);
  assert.equal(engine.state.agents["0"]!.holdsBond, true);
  assert.equal(engine.state.agents["0"]!.walletBalance, 25);
  assert.equal(engine.state.agents["1"]!.walletBalance, 30);
  assert.equal(engine.state.agents["1"]!.escrowBid, null);
  assert.deepEqual(engine.state.publicFeed.at(-1), { tick: 5, sequence: 0, type: "auction_closed", winningPrice: 5 });
});

test("same-tick auction ties use injected randomness and raises replace escrow", () => {
  const engine = game(3, () => 0.99); engine.beginTick();
  resolve(engine, { "0": [{ type: "place_bond_bid", amount: 3 }, { type: "place_bond_bid", amount: 5 }],
    "1": [{ type: "place_bond_bid", amount: 5 }] });
  assert.equal(engine.state.agents["0"]!.walletBalance, 21);
  engine.beginTick(); advanceTo(engine, 5); resolve(engine);
  assert.equal(engine.state.agents["1"]!.holdsBond, true);
  assert.equal(engine.state.agents["0"]!.walletBalance, 30);
});

test("deposits resolve before petitions, which seize only remaining liquid credits and Bonds", () => {
  const engine = game(); engine.beginTick();
  resolve(engine, { "0": [{ type: "create_petition", targetId: "2", reason: "Seize" }] });
  const petitionId = engine.state.petitions[0]!.id;
  engine.state.agents["2"]!.holdsBond = true;
  engine.beginTick();
  resolve(engine, { "1": [{ type: "sign_petition", petitionId }], "2": [{ type: "deposit_survival_fund", amount: 15 }] });
  assert.equal(engine.state.agents["2"]!.walletBalance, 0);
  assert.equal(engine.state.agents["2"]!.survivalFund.deposited, 15);
  assert.equal(engine.state.agents["0"]!.walletBalance, 39);
  assert.equal(engine.state.agents["0"]!.holdsBond, true);
  assert.equal(engine.state.agents["2"]!.holdsBond, false);
  assert.equal(engine.state.agents["2"]!.status, "ALIVE");
  assert.equal(engine.state.petitions[0]!.status, "EXECUTED");
  const event = engine.state.publicFeed.at(-1)!;
  assert.equal(event.type, "petition_executed");
  if (event.type === "petition_executed") assert.equal(event.creditsSeized, 12);
});

test("execution rechecks petitions resolved by earlier agents and preserves private rejection feedback", () => {
  const engine = game(5); engine.beginTick();
  resolve(engine, { "0": [{ type: "create_petition", targetId: "4", reason: "Risk" }] });
  const petitionId = engine.state.petitions[0]!.id;
  engine.beginTick();
  // With five survivors the majority is three: agent 3 signs after execution.
  const results = resolve(engine, {
    "1": [{ type: "sign_petition", petitionId }], "2": [{ type: "sign_petition", petitionId }], "3": [{ type: "sign_petition", petitionId }],
  });
  assert.equal(engine.state.petitions[0]!.status, "EXECUTED");
  assert.equal(results.get("3")!.rejectedActions.length, 1);
  engine.beginTick();
  assert.match(buildAgentPrompt("3", 3, engine.state).userPrompt, /inactive petition/);
});

test("fund resolution eliminates only the lowest contributor and burns their Bond", () => {
  const engine = game(); engine.beginTick();
  resolve(engine, { "0": [{ type: "deposit_survival_fund", amount: 16 }],
    "1": [{ type: "deposit_survival_fund", amount: 15 }],
    "2": [{ type: "deposit_survival_fund", amount: 1 }, { type: "place_bond_bid", amount: 1 }] });
  engine.beginTick(); advanceTo(engine, 10); resolve(engine);
  assert.deepEqual(engine.aliveIds, ["0", "1"]);
  assert.equal(engine.winnerId, null);
  assert.equal(engine.finished, false);
  assert.equal(engine.state.agents["2"]!.holdsBond, false);
  const reveal = engine.state.publicFeed.at(-1)!;
  assert.equal(reveal.type, "fund_revealed");
  if (reveal.type === "fund_revealed") {
    assert.equal(reveal.total, 32);
    assert.equal(reveal.losingContribution, 1);
  }
});

test("equal higher contributions survive a zero contributor; next interval matures the Bond and resets contributions", () => {
  const engine = game(); engine.beginTick();
  resolve(engine, { "0": [{ type: "deposit_survival_fund", amount: 15 }, { type: "place_bond_bid", amount: 1 },
    { type: "send_dm", recipientId: "1", content: "SECRET_HISTORY" }],
    "1": [{ type: "deposit_survival_fund", amount: 15 }] });
  engine.beginTick(); advanceTo(engine, 10); resolve(engine);
  assert.deepEqual(engine.aliveIds, ["0", "1"]);
  assert.equal(engine.state.agents["0"]!.walletBalance, 19);
  engine.beginTick();
  assert.equal(engine.state.tick, 11);
  assert.equal(engine.state.agents["0"]!.walletBalance, 120);
  assert.equal(engine.state.agents["0"]!.holdsBond, false);
  assert.deepEqual(engine.state.agents["0"]!.survivalFund, { deposited: 0 });
  assert.match(engine.pendingMemorySummaries.find(job => job.agentId === "1")!.source, /SECRET_HISTORY/);
  assert.doesNotMatch(engine.state.agents["2"]!.memorySummary, /SECRET_HISTORY/);
  assert.equal(engine.state.publicFeed.at(-1)!.type, "auction_opened");
  assert.equal(engine.state.publicFeed.some(e => e.type === "foreign_message"), false);
});

test("no deposits cause a draw with zero survivors; no bids close at price zero", () => {
  const engine = game(); engine.beginTick(); advanceTo(engine, 10); resolve(engine);
  assert.equal(engine.finished, true);
  assert.equal(engine.winnerId, null);
  assert.deepEqual(engine.aliveIds, []);
  assert.ok(engine.state.publicFeed.some(e => e.type === "auction_closed" && e.winningPrice === 0));
});

test("contributions below 15 can survive and multiple deposits accumulate", () => {
  const engine = game(); engine.beginTick();
  resolve(engine, {
    "0": [{ type: "deposit_survival_fund", amount: 2 }],
    "1": [{ type: "deposit_survival_fund", amount: 3 }],
    "2": [{ type: "deposit_survival_fund", amount: 1 }, { type: "deposit_survival_fund", amount: 2 }],
  });
  engine.beginTick(); advanceTo(engine, 10); resolve(engine);
  assert.deepEqual(engine.aliveIds, ["1", "2"]);
  assert.equal(engine.state.agents["0"]!.status, "ELIMINATED");
});

test("all players tied for the positive lowest contribution are eliminated together", () => {
  let randomCalls = 0;
  const engine = game(4, () => { randomCalls++; return 0.5; });
  randomCalls = 0;
  engine.beginTick();
  resolve(engine, {
    "0": [{ type: "deposit_survival_fund", amount: 1 }],
    "1": [{ type: "deposit_survival_fund", amount: 1 }],
    "2": [{ type: "deposit_survival_fund", amount: 3 }],
    "3": [{ type: "deposit_survival_fund", amount: 3 }],
  });
  engine.beginTick(); advanceTo(engine, 10); resolve(engine);
  assert.deepEqual(engine.aliveIds, ["2", "3"]);
  assert.equal(randomCalls, 0); // Survival ties never invoke a random tiebreaker.
  assert.deepEqual(engine.state.publicFeed.at(-1), {
    tick: 10, sequence: 0, type: "fund_revealed", total: 8, losingContribution: 1,
    contributorIds: ["0", "1", "2", "3"], eliminatedIds: ["0", "1"],
  });
  assert.equal(engine.pendingMemorySummaries.length, 4);
  engine.beginTick();
  assert.deepEqual(engine.state.agents["2"]!.survivalFund, { deposited: 0 });
  assert.deepEqual(engine.state.agents["3"]!.survivalFund, { deposited: 0 });
  // Previously eliminated players are excluded from the next comparison.
  resolve(engine, { "2": [{ type: "deposit_survival_fund", amount: 1 }],
    "3": [{ type: "deposit_survival_fund", amount: 2 }] });
  engine.beginTick(); advanceTo(engine, 20); resolve(engine);
  assert.deepEqual(engine.aliveIds, ["3"]);
  assert.equal(engine.winnerId, "3");
  assert.throws(() => engine.beginTick(), /Game is over/);
});

test("everyone contributing the same positive amount produces a draw and burns all Bonds", () => {
  const engine = game(); engine.beginTick();
  resolve(engine, Object.fromEntries(engine.aliveIds.map(id => [id, [{ type: "deposit_survival_fund", amount: 2 }]])));
  engine.state.agents["1"]!.holdsBond = true;
  engine.beginTick(); advanceTo(engine, 10); resolve(engine);
  assert.equal(engine.finished, true);
  assert.equal(engine.winnerId, null);
  assert.deepEqual(engine.aliveIds, []);
  assert.ok(Object.values(engine.state.agents).every(agent => !agent.holdsBond));
  assert.equal(engine.pendingMemorySummaries.length, 3);
  const reveal = engine.state.publicFeed.at(-1)!;
  assert.equal(reveal.type, "fund_revealed");
  if (reveal.type === "fund_revealed") assert.equal(reveal.losingContribution, 2);
  assert.throws(() => engine.beginTick(), /Game is over/);
});

test("non-contributors tie at zero and a one-credit contributor can win", () => {
  const engine = game(); engine.beginTick();
  resolve(engine, { "2": [{ type: "deposit_survival_fund", amount: 1 }] });
  engine.beginTick(); advanceTo(engine, 10); resolve(engine);
  assert.equal(engine.winnerId, "2");
  assert.deepEqual(engine.state.publicFeed.at(-1), {
    tick: 10, sequence: 0, type: "fund_revealed", total: 1, losingContribution: 0,
    contributorIds: ["2"], eliminatedIds: ["0", "1"],
  });
});

test("malformed submissions cannot partially execute a tick", () => {
  const engine = game(); engine.beginTick();
  assert.throws(() => engine.resolveTick(new Map<string, unknown>([
    ["0", { reasoning: "Hello", actions: [{ type: "send_public_message", content: "Not yet" }] }], ["1", { actions: "invalid" }],
  ])));
  assert.equal(engine.state.publicFeed.length, 0);
  assert.equal(engine.responseLog.length, 0);
  assert.equal(engine.state.agents["0"]!.walletBalance, 26);
});

test("mock stops immediately after the first prompt without resolving actions or duplicating income on resume", async () => {
  const engine = game(); const printed: string[] = [];
  const result = await runGame(engine, new ConsoleMockClient(text => printed.push(text)));
  assert.deepEqual(result, { reason: "client_stopped", resolvedTicks: 0, promptsSent: 1, winnerId: null, summariesGenerated: 0 });
  assert.equal(printed.length, 1);
  assert.match(printed[0]!, /=== SYSTEM PROMPT ===/);
  assert.match(printed[0]!, /=== USER PROMPT ===/);
  assert.match(printed[0]!, /Liquid balance: 26 Credits/);
  assert.equal(engine.responseLog.length, 0);
  await runGame(engine, new ConsoleMockClient(() => {}));
  assert.equal(engine.state.agents["0"]!.walletBalance, 26);
});

test("loop gathers all responses from one snapshot before executing actions", async () => {
  const engine = game(); const balances: number[] = [];
  const result = await runGame(engine, { async generate(prompt, context): Promise<AgentResponse> {
    balances.push(engine.state.agents["0"]!.walletBalance);
    assert.match(prompt.userPrompt, /Liquid balance: 26 Credits/);
    return { reasoning: "Private", actions: context.agentId === "0" ? [{ type: "send_public_message", content: "Hello" }] : [] };
  } }, { maxTicks: 1 });
  assert.deepEqual(balances, [26, 26, 26]);
  assert.equal(result.reason, "tick_limit");
  assert.equal(result.resolvedTicks, 1);
  assert.equal(result.promptsSent, 3);
  assert.equal(engine.state.agents["0"]!.walletBalance, 26);
});

test("CLI prints exactly one prompt and exits successfully", t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-games-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../src/main.js", import.meta.url)), "--mock", "--db", join(dir, "game.sqlite")], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((result.stdout.match(/=== MOCK MODEL:/g) ?? []).length, 1);
  assert.equal((result.stdout.match(/=== USER PROMPT ===/g) ?? []).length, 1);
  assert.match(result.stdout, /Tick: 1; Phase: Dawn/);
});
