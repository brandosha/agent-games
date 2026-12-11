import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GameEngine, STARTING_BALANCES, SqliteGameStore, buildAgentPrompt, buildAgentView,
  inspectPlayerState, validateAgentActions, type AgentAction, type GameCheckpoint } from "../src/index.js";

function resolve(engine: GameEngine, actions: Record<string, AgentAction[]> = {}) {
  return engine.resolveTick(new Map(Object.entries(actions).map(([id, actions]) => [id, { reasoning: "Test financing", actions }])));
}
function advance(engine: GameEngine, tick: number) {
  while (engine.state.tick < tick) { engine.beginTick(); resolve(engine); }
}
function financedAuction() {
  const engine = new GameEngine({ seed: 123 });
  const holder = engine.aliveIds.find(id => engine.state.startingBalances[id] === 44)!;
  const lender = engine.aliveIds.find(id => engine.state.startingBalances[id] === 39)!;
  const loser = engine.aliveIds.find(id => id !== holder && id !== lender)!;
  engine.beginTick();
  resolve(engine, { [lender]: [{ type: "transfer_credits", recipientId: holder, amount: 15 }] });
  engine.beginTick();
  const actions = Object.fromEntries(engine.aliveIds.map(id => [id,
    id === holder ? [{ type: "place_bond_bid", amount: 59 }, { type: "deposit_survival_fund", amount: 1 }]
    : id === loser ? [] : [{ type: "deposit_survival_fund", amount: 2 }],
  ])) as Record<string, AgentAction[]>;
  resolve(engine, actions);
  engine.beginTick();
  resolve(engine, { [holder]: [{ type: "place_bond_bid", amount: 60 }] });
  advance(engine, 5);
  return { engine, holder, lender, loser };
}
const checkpoint = (engine: GameEngine): GameCheckpoint => ({ version: 6, engine: engine.snapshot(), pendingTurn: null });

test("standard starting wealth is shuffled reproducibly, totals 250, and is independent of backstory", () => {
  const engine = new GameEngine({ seed: 1 });
  const balances = Object.values(engine.state.startingBalances);
  assert.deepEqual([...balances].sort((a, b) => a - b), [...STARTING_BALANCES]);
  assert.equal(balances.reduce((a, b) => a + b, 0), 250);
  assert.deepEqual(new GameEngine({ seed: 1 }).state.startingBalances, engine.state.startingBalances);
  assert.notDeepEqual(new GameEngine({ seed: 2 }).state.startingBalances, engine.state.startingBalances);
  const changed = new GameEngine({ seed: 1, agents: Object.values(engine.state.agents).map(a => ({ ...a, archetype: "Different history" })) });
  assert.deepEqual(changed.state.startingBalances, engine.state.startingBalances);
  for (const id of engine.aliveIds) assert.equal(engine.state.agents[id]!.walletBalance, engine.state.startingBalances[id]);
  assert.deepEqual(engine.state.bondAuction, { minimumBid: 59, payout: 148 });
  assert.throws(() => new GameEngine({ startingBalances: [1] }), /one nonnegative/);
  assert.throws(() => new GameEngine({ startingBalances: Array(10).fill(-1) }), /one nonnegative/);
  assert.throws(() => new GameEngine({ startingBalances: Array(10).fill(1.5) }), /one nonnegative/);
});

test("all players see initial assignments and terms without leaking later wallets, and views are copies", () => {
  const engine = new GameEngine({ seed: 1 }); engine.beginTick();
  engine.state.agents.maya!.walletBalance = 987654;
  Object.assign(engine.state.startingBalances, { unexpected: 999999 });
  Object.assign(engine.state.bondAuction, { ownerSecret: "SECRET_OWNER" });
  for (const id of engine.aliveIds.filter(id => id !== "maya")) {
    const view = buildAgentView(id, 1, engine.state);
    const prompt = buildAgentPrompt(id, 1, engine.state);
    assert.equal(Object.keys(view.startingBalances).length, 10);
    assert.equal(view.startingBalances.maya, engine.state.startingBalances.maya);
    assert.match(prompt.systemPrompt, /randomly assigned independently of identity and backstory/);
    assert.match(prompt.systemPrompt, /AFTER all surviving Bonds mature but BEFORE income/);
    assert.match(prompt.systemPrompt, /minimum bid is B \+ 15 Credits/);
    assert.match(prompt.systemPrompt, /ceil\(2\.5 times that minimum\)/);
    assert.match(prompt.systemPrompt, /actual winning price do not change them/);
    assert.match(prompt.systemPrompt, /no Bond is issued and no payout occurs/);
    assert.doesNotMatch(prompt.systemPrompt, /receives 100 Credits/);
    assert.match(prompt.userPrompt, /Minimum bid: 59 Credits/);
    assert.match(prompt.userPrompt, /Bond payout at maturity: 148 Credits/);
    assert.doesNotMatch(JSON.stringify({ view, prompt }), /987654|999999|SECRET_OWNER/);
    view.startingBalances.maya = 0; view.bondAuction.minimumBid = 1;
    assert.notEqual(engine.state.startingBalances.maya, 0);
    assert.equal(engine.state.bondAuction.minimumBid, 59);
  }
});

test("below-minimum bids are rejected, even if affordable, without charging or escrowing funds", () => {
  const engine = new GameEngine({ seed: 1 }); engine.beginTick();
  const id = engine.aliveIds[0]!; engine.state.agents[id]!.walletBalance = 100;
  const results = resolve(engine, { [id]: [{ type: "place_bond_bid", amount: 58 }] });
  assert.match(results.get(id)!.rejectedActions[0]!.reason, /at least 59/);
  assert.equal(engine.state.agents[id]!.walletBalance, 100);
  assert.equal(engine.state.agents[id]!.escrowBid, null);
  const valid = validateAgentActions(id, [{ type: "place_bond_bid", amount: 59 }], engine.state);
  assert.equal(valid.validActions.length, 1);
});

test("without financing nobody can meet the first minimum and the bond remains unsold", () => {
  const engine = new GameEngine({ seed: 1 }); engine.beginTick();
  resolve(engine); advance(engine, 5);
  for (const id of engine.aliveIds) {
    assert.ok(engine.state.agents[id]!.walletBalance < 59);
    assert.match(validateAgentActions(id, [{ type: "place_bond_bid", amount: 59 }], engine.state).rejectedActions[0]!.reason, /Insufficient/);
  }
  assert.ok(Object.values(engine.state.agents).every(a => !a.holdsBond));
  assert.deepEqual(engine.state.publicFeed.at(-1), { tick: 5, sequence: 0, type: "auction_closed", winningPrice: 0 });
  const doomed = engine.aliveIds[0]!;
  engine.beginTick();
  resolve(engine, Object.fromEntries(engine.aliveIds.filter(id => id !== doomed)
    .map(id => [id, [{ type: "deposit_survival_fund", amount: 1 }]])));
  advance(engine, 10); engine.beginTick();
  assert.ok(!Object.values(engine.state.privateEvents).flat().some(event => event.kind === "bond_matured"));
});

test("transfers finance bids, terms stay frozen, and payout uses the minimum rather than the winning bid", () => {
  const { engine, holder, lender } = financedAuction();
  assert.equal(engine.state.agents[holder]!.holdsBond, true);
  assert.equal(engine.state.transactions[0]!.fromId, lender);
  assert.deepEqual(engine.state.bondAuction, { minimumBid: 59, payout: 148 });
  const close = engine.state.publicFeed.at(-1)!;
  assert.equal(close.type, "auction_closed");
  if (close.type === "auction_closed") assert.equal(close.winningPrice, 60);
  advance(engine, 10);
  const priorWallet = engine.state.agents[holder]!.walletBalance;
  assert.equal(engine.state.agents[holder]!.status, "ALIVE");
  engine.beginTick();
  assert.equal(engine.state.agents[holder]!.walletBalance, priorWallet + 148 + 1);
  assert.ok(engine.state.privateEvents[holder]!.some(e => e.kind === "bond_matured" && e.creditsDelta === 148));
  const richestBeforeIncome = Math.max(...engine.aliveIds.map(id => engine.state.agents[id]!.walletBalance - 1));
  assert.equal(engine.state.bondAuction.minimumBid, richestBeforeIncome + 15);
  assert.equal(engine.state.bondAuction.payout, Math.ceil((richestBeforeIncome + 15) * 2.5));
  const terms = structuredClone(engine.state.bondAuction);
  resolve(engine, { [holder]: [{ type: "transfer_credits", recipientId: lender, amount: 20 }] });
  assert.deepEqual(engine.state.bondAuction, terms);
  assert.deepEqual(engine.state.publicFeed.find(e => e.type === "auction_opened" && e.tick === 11), {
    tick: 11, sequence: 0, preTick: true, type: "auction_opened", ...terms,
  });
});

test("elimination burns a financed bond and surviving richest wallets alone set the next minimum", () => {
  const { engine, holder } = financedAuction();
  // Give everyone else more than the holder's 1-credit contribution.
  engine.beginTick(); resolve(engine, Object.fromEntries(engine.aliveIds.filter(id => id !== holder).map(id => [id, [{ type: "deposit_survival_fund", amount: 2 }]])));
  advance(engine, 10);
  assert.equal(engine.state.agents[holder]!.status, "ELIMINATED");
  assert.equal(engine.state.agents[holder]!.holdsBond, false);
  const richest = Math.max(...engine.aliveIds.map(id => engine.state.agents[id]!.walletBalance));
  engine.beginTick();
  assert.equal(engine.state.bondAuction.minimumBid, richest + 15);
  assert.ok(!Object.values(engine.state.privateEvents).flat().some(e => e.kind === "bond_matured"));
});

test("petitions transfer a financed bond with its original payout", () => {
  const engine = new GameEngine({ seed: 1, agents: ["a", "b", "c"].map(id => ({ id, name: id, archetype: "Test" })), startingBalances: [100, 100, 100] });
  engine.beginTick(); resolve(engine, { b: [{ type: "transfer_credits", recipientId: "a", amount: 20 }] });
  engine.beginTick(); resolve(engine, {
    a: [{ type: "place_bond_bid", amount: 115 }, { type: "deposit_survival_fund", amount: 2 }],
    b: [{ type: "deposit_survival_fund", amount: 1 }], c: [{ type: "deposit_survival_fund", amount: 2 }],
  });
  advance(engine, 5);
  engine.beginTick(); resolve(engine, { c: [{ type: "create_petition", targetId: "a", reason: "Transfer bond" }] });
  const petitionId = engine.state.petitions[0]!.id;
  engine.beginTick(); resolve(engine, { b: [{ type: "sign_petition", petitionId }] });
  assert.equal(engine.state.agents.c!.holdsBond, true);
  assert.equal(engine.state.agents.a!.holdsBond, false);
  advance(engine, 10);
  const before = engine.state.agents.c!.walletBalance;
  engine.beginTick();
  assert.equal(engine.state.agents.c!.walletBalance, before + 288 + 1);
});

test("save/resume preserves shuffled wealth, fixed terms, RNG, and maturity exactly once", t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-games-financing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SqliteGameStore(join(dir, "game.sqlite"));
  t.after(() => store.close());
  const { engine, holder, loser } = financedAuction(); advance(engine, 10);
  store.save(checkpoint(engine));
  const restored = GameEngine.fromSnapshot(store.load()!.engine);
  assert.deepEqual(restored.snapshot(), engine.snapshot());
  assert.deepEqual(restored.shuffledAgentIds(), engine.shuffledAgentIds());
  restored.beginTick(); engine.beginTick();
  assert.deepEqual(restored.snapshot(), engine.snapshot());
  store.save(checkpoint(restored));
  const again = GameEngine.fromSnapshot(store.load()!.engine);
  assert.throws(() => again.beginTick(), /already prepared/);
  assert.equal(again.state.agents[holder]!.walletBalance, restored.state.agents[holder]!.walletBalance);
  assert.deepEqual(again.state.startingBalances, restored.state.startingBalances);
  const report = inspectPlayerState(checkpoint(again), loser);
  assert.equal(report.view.clock.tick, 10);
  assert.deepEqual(report.view.bondAuction, { minimumBid: 59, payout: 148 });
});
