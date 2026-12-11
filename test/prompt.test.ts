import { fixtureGame } from "./fixtures.js";
import assert from "node:assert/strict";
import test from "node:test";
import { AgentActionSchema, AgentResponseSchema, GameEngine, buildAgentPrompt, buildAgentView, validateAgentActions } from "../src/index.js";
import type { AgentState, GameState } from "../src/index.js";

function fixture(): GameState {
  const agent = (id: string): AgentState => ({ id, name: id.toUpperCase(), archetype: "Patient negotiator", status: "ALIVE", walletBalance: 25,
    holdsBond: false, escrowBid: null, survivalFund: { deposited: 0 }, memorySummary: `Memory of ${id}`, memoryThroughTick: 0 });
  return { tick: 2, startingBalances: { a: 25, b: 25, c: 25, d: 25 }, bondAuction: { minimumBid: 1, payout: 100 }, agents: { a: agent("a"), b: agent("b"), c: agent("c"), d: { ...agent("d"), status: "ELIMINATED" } },
    publicFeed: [], directMessages: [], groupChats: [], transactions: [], petitions: [], validationFeedback: {}, actionHistory: {}, reasoningHistory: {}, privateEvents: {} };
}
const at = (sequence = 0) => ({ tick: 1, sequence });

test("schemas validate all nine action variants and reject invalid payloads", () => {
  const actions = [
    { type: "send_public_message", content: "Hello" }, { type: "send_dm", recipientId: "b", content: "Hello" },
    { type: "create_group_chat", roomName: "Alliance", memberIds: ["b"] }, { type: "send_group_message", roomId: "room", content: "Hello" },
    { type: "transfer_credits", recipientId: "b", amount: 1 }, { type: "place_bond_bid", amount: 1 },
    { type: "create_petition", targetId: "b", reason: "Risk" }, { type: "sign_petition", petitionId: "p" },
    { type: "deposit_survival_fund", amount: 5 },
  ];
  assert.equal(AgentResponseSchema.parse({ reasoning: "Save for survival", actions }).actions.length, 9);
  for (const action of [
    { type: "send_public_message", content: "" }, { type: "send_dm", recipientId: "b", content: "x".repeat(401) },
    { type: "create_group_chat", roomName: "x".repeat(41), memberIds: [] },
    { type: "create_petition", targetId: "b", reason: "x".repeat(201) },
    { type: "deposit_survival_fund", fund: "C", amount: 5 }, { type: "place_bond_bid", amount: 1.5 },
    { type: "transfer_credits", recipientId: "b", amount: 0 }, { type: "unknown" },
  ]) assert.equal(AgentActionSchema.safeParse(action).success, false);
  assert.deepEqual(AgentResponseSchema.parse({ reasoning: "Wait", actions: [] }).actions, []);
});

test("privacy projection strips unrelated records and unexpected nested engine fields", () => {
  const state = fixture();
  Object.assign(state.agents.b!, { walletBalance: 999999, reasoning: "SECRET_REASONING", memorySummary: "SECRET_MEMORY" });
  state.directMessages = [
    { ...at(), senderId: "b", recipientId: "c", content: "SECRET_DM" },
    Object.assign({ ...at(), senderId: "b", recipientId: "a", content: "visible dm" }, { reasoning: "SECRET_DM_FIELD" }),
  ];
  state.groupChats = [
    { id: "SECRET_ROOM", roomName: "SECRET_NAME", memberIds: ["b", "c"], messages: [] },
    Object.assign({ id: "visible-room", roomName: "allies", memberIds: ["a", "b"], messages: [
      Object.assign({ ...at(), senderId: "b", content: "visible group" }, { reasoning: "SECRET_GROUP_FIELD" }),
    ] }, { secret: "SECRET_ROOM_FIELD" }),
  ];
  state.transactions = [
    { ...at(), fromId: "b", toId: "c", amount: 999999 },
    Object.assign({ ...at(), fromId: "b", toId: "a", amount: 3 }, { balanceAfter: "SECRET_BALANCE" }),
  ];
  state.publicFeed = [
    Object.assign({ ...at(), type: "auction_closed" as const, winningPrice: 2 }, { winnerId: "SECRET_WINNER", losingBids: "SECRET_BIDS" }),
    Object.assign({ ...at(), type: "fund_revealed" as const, total: 15, losingContribution: 3, contributorIds: ["a", "b", "c"], eliminatedIds: ["c"] }, { individualDeposits: "SECRET_DEPOSITS" }),
  ];
  state.validationFeedback.b = [{ tick: 1, rejectedActions: [{ action: { type: "send_public_message", content: "SECRET_REJECTION" }, reason: "SECRET_FEEDBACK" }] }];
  Object.assign(state, { liveFundTotals: "SECRET_TOTALS", reasoning: "SECRET_GLOBAL" });
  Object.assign(state.agents.a!.survivalFund, { otherDeposit: "SECRET_SELF_EXTRA" });
  const prompt = buildAgentPrompt("a", 2, state);
  const view = buildAgentView("a", 2, state);
  const rendered = JSON.stringify({ prompt, view });
  assert.doesNotMatch(rendered, /SECRET_|999999/);
  assert.match(rendered, /visible dm/);
  assert.match(rendered, /visible group/);
  assert.match(prompt.userPrompt, /"losingContribution": 3/);
  assert.equal(view.ownTransactions.length, 1);
  view.groupChats[0]!.memberIds.push("tamper");
  assert.equal(state.groupChats[1]!.memberIds.includes("tamper"), false);
});

test("system prompt is static across ticks and dynamic sections follow the specified order", () => {
  const state = fixture();
  const first = buildAgentPrompt("a", 2, state);
  state.tick = 10;
  state.agents.a!.walletBalance = 7;
  state.agents.a!.survivalFund = { deposited: 3 };
  const last = buildAgentPrompt("a", 10, state);
  assert.equal(first.systemPrompt, last.systemPrompt);
  assert.match(last.userPrompt, /Phase: Midnight/);
  assert.match(last.userPrompt, /Petition majority needed: 2/);
  assert.match(last.userPrompt, /Bond auction is closed/);
  assert.match(last.userPrompt, /contribution this interval: 3 Credits/);
  assert.match(last.userPrompt, /You have 7 liquid Credits\. Total action costs cannot exceed 7/);
  const headings = ["PUBLIC STARTING BALANCES", "LONG-TERM MEMORY", "COMPLETED HISTORY", "CLOCK & ROSTER", "YOUR PRIVATE STATE", "CURRENT PRE-TICK ANNOUNCEMENTS", "SUMMARIZED SURVIVAL RESULTS", "ACTION ERRORS", "YOUR TURN"];
  const positions = headings.map(h => last.userPrompt.indexOf(h));
  assert.ok(positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1]!)));
});

test("players share rules and schema before their distinct trusted identities", () => {
  const state = fixture();
  const a = buildAgentPrompt("a", 2, state);
  const b = buildAgentPrompt("b", 2, state);
  const split = "\n\nYOUR IDENTITY\n";
  assert.equal(a.systemPrompt.split(split)[0], b.systemPrompt.split(split)[0]);
  assert.match(a.systemPrompt.split(split)[0]!, /AgentResponseSchema/);
  assert.match(a.systemPrompt.split(split)[1]!, /You are A \(agent ID: a\)/);
  assert.match(b.systemPrompt.split(split)[1]!, /You are B \(agent ID: b\)/);
  assert.deepEqual(buildAgentPrompt("a", 2, state), a);
});

test("all ten default players receive private backstories and shared guidance without inherited game facts", () => {
  const engine = fixtureGame({ seed: 1 }); engine.beginTick();
  const agents = Object.values(engine.state.agents);
  assert.equal(agents.length, 10);
  assert.equal(new Set(agents.map(agent => agent.archetype)).size, 10);
  const sharedPrefixes = new Set<string>();
  for (const agent of agents) {
    const prompt = buildAgentPrompt(agent.id, 1, engine.state);
    const [shared, identity] = prompt.systemPrompt.split("\n\nYOUR IDENTITY\n");
    sharedPrefixes.add(shared!);
    assert.match(shared!, /identify your main competitive threat, question any claimed safe contribution/);
    assert.match(shared!, /decide whether an existing agreement still benefits you/);
    assert.match(shared!, /specify the action, timing, and benefit to each participant/);
    assert.match(shared!, /backstory is fictional character history/);
    assert.match(shared!, /does not establish facts about the current game or other players/);
    assert.match(shared!, /carry over assets or relationships, or override the current rules/);
    assert.ok(identity!.includes(agent.archetype));
    assert.match(identity!, /Backstory:/);
    assert.doesNotMatch(identity!, /Personality and strategy:|Weakness:|Prefer /);
    for (const other of agents.filter(other => other.id !== agent.id)) {
      assert.ok(!prompt.systemPrompt.includes(other.archetype));
      assert.ok(!prompt.userPrompt.includes(other.archetype));
    }
  }
  assert.equal(sharedPrefixes.size, 1);
});

test("prompts explain the single-fund minimum tie rule and schemas require no fund choice", () => {
  const prompt = buildAgentPrompt("a", 2, fixture());
  assert.match(prompt.systemPrompt, /There is one Survival Fund/);
  assert.match(prompt.systemPrompt, /losing contribution .*shared by all eliminated agents.*are public/);
  assert.match(prompt.systemPrompt, /Surviving agents' individual contribution amounts remain private/);
  assert.match(prompt.systemPrompt, /no fixed minimum/);
  assert.match(prompt.systemPrompt, /counting non-contributors as 0/);
  assert.match(prompt.systemPrompt, /every agent tied for the lowest contribution is eliminated simultaneously/);
  assert.match(prompt.systemPrompt, /At least one player is always eliminated at every Survival Fund evaluation/);
  assert.match(prompt.systemPrompt, /single lowest contributor is eliminated even when no contributions are tied/);
  assert.match(prompt.systemPrompt, /Distinct or staggered contributions cannot save everyone/);
  assert.match(prompt.systemPrompt, /contributions of 3, 4, and 5 eliminate the player who paid 3/);
  assert.match(prompt.systemPrompt, /contributions of 3, 3, and 5 eliminate both players who paid 3/);
  assert.match(prompt.systemPrompt, /everyone is eliminated and the game ends in a draw/);
  assert.doesNotMatch(prompt.systemPrompt + prompt.userPrompt, /Fund A|Fund B|fund locks|deposit progress|Survival Fund lock/);
  assert.deepEqual(AgentActionSchema.parse({ type: "deposit_survival_fund", amount: 1 }),
    { type: "deposit_survival_fund", amount: 1 });
  for (const action of [
    { type: "deposit_survival_fund", fund: "A", amount: 1 },
    { type: "deposit_survival_fund", amount: 0 },
    { type: "deposit_survival_fund", amount: -1 },
  ]) assert.equal(AgentActionSchema.safeParse(action).success, false);
});

test("prompts explain free communication even at zero balance without per-seat fees", () => {
  const state = fixture(); state.agents.a!.walletBalance = 0;
  const prompt = buildAgentPrompt("a", 2, state);
  assert.match(prompt.systemPrompt, /All communication is free: public messages, DMs, group creation \(regardless of member count\), and group messages cost 0 Credits/);
  assert.match(prompt.systemPrompt, /available even with a zero liquid balance/);
  assert.doesNotMatch(prompt.systemPrompt, /Public message: 2|DM: 1|Group creation: 10|extra seat|Group message: 1/);
});

test("survival reminders distinguish safe ties from the losing minimum", () => {
  const prompt = buildAgentPrompt("a", 2, fixture());
  assert.match(prompt.systemPrompt, /\[3, 5, 5, 7\] eliminate ONLY the player who paid 3/);
  assert.match(prompt.systemPrompt, /two players tied at 5 BOTH SURVIVE/);
  assert.match(prompt.systemPrompt, /Only the lowest contribution is fatal; ties above it are safe/);
  assert.match(prompt.systemPrompt, /Never lower your planned contribution merely to avoid matching someone/);
  assert.match(prompt.userPrompt, /lowest contributor\(s\) are eliminated; matching a higher amount is SAFE/);
});

test("bond maximum is explicitly historical and starting assignments precede changing memory", () => {
  const state = fixture(); state.bondAuction = { minimumBid: 174, payout: 435 };
  const first = buildAgentPrompt("a", 2, state);
  assert.match(first.userPrompt, /richest survivor held 159 Credits at interval start, after maturity and before income or actions; this is not their current balance/);
  const initialPrefix = first.userPrompt.split("=== LONG-TERM MEMORY ===")[0]!;
  state.tick = 11; state.agents.a!.memorySummary = "New memory";
  state.agents.a!.memoryThroughTick = 10;
  state.bondAuction = { minimumBid: 485, payout: 1213 };
  const second = buildAgentPrompt("a", 11, state);
  assert.ok(second.userPrompt.startsWith(initialPrefix));
  assert.match(second.userPrompt, /richest survivor held 470 Credits at interval start/);
});

test("summarized ticks stay out of the transcript while boundary results, new events, and errors remain", () => {
  const state = fixture(); state.tick = 12;
  state.agents.a!.memoryThroughTick = 10; state.agents.a!.memorySummary = "Compressed history";
  state.reasoningHistory.a = [
    { tick: 10, reasoning: "ALREADY_SUMMARIZED_REASON" },
    { tick: 11, reasoning: "UNSUMMARIZED_REASON" },
  ];
  state.publicFeed = [
    { tick: 10, sequence: 0, type: "fund_revealed", total: 10, losingContribution: 3, contributorIds: ["a", "b", "c"], eliminatedIds: ["c"] },
    { tick: 11, sequence: 0, type: "public_message", senderId: "b", content: "SINGLE_PUBLIC_MESSAGE" },
    { tick: 12, preTick: true, sequence: 0, type: "foreign_message", content: "CURRENT_ALERT" },
  ];
  state.directMessages = [{ tick: 11, sequence: 1, senderId: "b", recipientId: "a", content: "SINGLE_DM_MESSAGE" }];
  state.groupChats = [{ id: "r", roomName: "Team", memberIds: ["a", "b"], messages: [
    { tick: 11, sequence: 2, senderId: "b", content: "SINGLE_GROUP_MESSAGE" },
  ] }];
  state.transactions = [{ tick: 11, sequence: 3, fromId: "b", toId: "a", amount: 7 }];
  state.validationFeedback.a = [{ tick: 11, rejectedActions: [
    { action: { type: "send_dm", recipientId: "a", content: "Rejected" }, reason: "PRESERVED_ERROR" },
  ] }];
  const prompt = buildAgentPrompt("a", 12, state).userPrompt;
  assert.doesNotMatch(prompt, /COMPLETED TICK 10|ALREADY_SUMMARIZED_REASON|NEW SINCE LAST TICK/);
  assert.match(prompt, /COMPLETED TICK 11/);
  assert.match(prompt, /UNSUMMARIZED_REASON/);
  assert.match(prompt, /PRESERVED_ERROR/);
  for (const value of ["SINGLE_PUBLIC_MESSAGE", "SINGLE_DM_MESSAGE", "SINGLE_GROUP_MESSAGE", "CURRENT_ALERT", '"amount": 7', '"losingContribution": 3']) {
    assert.equal(prompt.split(value).length - 1, 1, value);
  }
  // A delayed summary must not cause unsummarized reasoning to disappear.
  state.agents.a!.memoryThroughTick = 0;
  assert.match(buildAgentPrompt("a", 12, state).userPrompt, /ALREADY_SUMMARIZED_REASON/);
});

test("completed tick blocks append after stable memory while current state changes at the end", () => {
  const state = fixture();
  state.reasoningHistory.a = [{ tick: 1, reasoning: "Past belief" }];
  state.directMessages = [{ ...at(), senderId: "b", recipientId: "a", content: "Past claim" }];
  state.publicFeed = [{ tick: 2, preTick: true, sequence: 0, type: "foreign_message", content: "New announcement" }];
  const first = buildAgentPrompt("a", 2, state);
  const prefix = first.userPrompt.split("=== CLOCK & ROSTER ===")[0]!.trimEnd();
  assert.ok(first.userPrompt.startsWith("=== PUBLIC STARTING BALANCES ==="));
  assert.doesNotMatch(prefix, /New announcement/);
  state.tick = 3;
  state.agents.a!.walletBalance++;
  state.reasoningHistory.a.push({ tick: 2, reasoning: "Later belief" });
  state.publicFeed.push({ tick: 2, sequence: 1, type: "public_message", senderId: "b", content: "Later claim" });
  const second = buildAgentPrompt("a", 3, state);
  assert.ok(second.userPrompt.startsWith(prefix));
  assert.ok(second.userPrompt.indexOf("=== COMPLETED TICK 1 ===") < second.userPrompt.indexOf("=== COMPLETED TICK 2 ==="));
  const secondPrefix = second.userPrompt.split("=== CLOCK & ROSTER ===")[0]!;
  assert.match(secondPrefix, /New announcement/);
  assert.match(secondPrefix, /Later belief/);
  assert.match(second.userPrompt, /Liquid balance: 26/);
  // A memory update may deliberately replace the history prefix at rollover.
  state.tick = 11;
  state.agents.a!.memoryThroughTick = 10;
  state.agents.a!.memorySummary = "Compressed memory";
  const reset = buildAgentPrompt("a", 11, state);
  assert.match(reset.userPrompt, /Compressed memory/);
  assert.doesNotMatch(reset.userPrompt, /Past claim|Past belief|Later belief/);
});

test("log merges channels chronologically, excludes future events, and delta includes only previous tick", () => {
  const state = fixture(); state.tick = 3;
  state.publicFeed = [
    { ...at(3), type: "public_message", senderId: "b", content: "third" },
    { tick: 2, sequence: 0, type: "foreign_message", content: "new-foreign-message" },
    { tick: 3, sequence: 0, type: "foreign_message", content: "FUTURE" },
  ];
  state.directMessages = [{ ...at(1), senderId: "b", recipientId: "a", content: "first" },
    { tick: 2, sequence: 1, senderId: "b", recipientId: "a", content: "new-dm" }];
  state.transactions = [{ ...at(2), fromId: "a", toId: "b", amount: 1 }];
  const prompt = buildAgentPrompt("a", 3, state).userPrompt;
  const view = buildAgentView("a", 3, state);
  assert.ok(prompt.indexOf("first") < prompt.indexOf('"channel": "transfer"'));
  assert.ok(prompt.indexOf('"channel": "transfer"') < prompt.indexOf("third"));
  assert.doesNotMatch(prompt, /FUTURE/);
  assert.equal(view.lastTickResults.publicFeed.length, 1);
  assert.equal(view.lastTickResults.privateDms[0]?.content, "new-dm");
  assert.equal(view.lastTickResults.incomingTransfers.length, 0);
});

test("fund reset boundary preserves public fund reveal, pre-tick Foreign Message, and rejection feedback", () => {
  const state = fixture(); state.tick = 11;
  state.publicFeed = [
    { tick: 10, sequence: 0, type: "fund_revealed", total: 10, contributorIds: ["a", "b"], eliminatedIds: [] },
    { tick: 11, preTick: true, sequence: 0, type: "foreign_message", content: "A public tip" },
  ];
  state.validationFeedback.a = [{ tick: 10, rejectedActions: [{ action: { type: "place_bond_bid", amount: 3 }, reason: "Auction closed" }] }];
  const view = buildAgentView("a", 11, state);
  assert.equal(view.clock.phaseName, "Dawn");
  assert.equal(view.lastTickResults.publicFeed.length, 2);
  assert.equal(view.lastTickResults.rejectedActions.length, 1);
});

test("invalid clocks, unknown agents, and eliminated agents cannot get prompts", () => {
  const state = fixture();
  for (const [id, tick] of [["missing", 2], ["d", 2], ["a", 0], ["a", -1], ["a", 11], ["a", 2.5], ["a", Number.MAX_SAFE_INTEGER + 1]] as const) {
    assert.throws(() => buildAgentPrompt(id, tick, state));
  }
});

test("budget simulation charges accepted actions only and never mutates economic state", () => {
  const state = fixture(); state.agents.a!.walletBalance = 6;
  const before = structuredClone(state.agents);
  const result = validateAgentActions("a", [
    { type: "send_public_message", content: "hello" },
    { type: "transfer_credits", recipientId: "b", amount: 5 },
    { type: "deposit_survival_fund", amount: 4 },
    { type: "send_dm", recipientId: "b", content: "free even after spending" },
    { type: "create_petition", targetId: "b", reason: "Free action" },
  ], state);
  assert.deepEqual(result.validActions.map(a => a.type), ["send_public_message", "transfer_credits", "send_dm", "create_petition"]);
  assert.equal(result.rejectedActions.length, 1);
  assert.deepEqual(state.agents, before);
});

test("escrow replacement charges only bid delta, supports successive raises, rejects late and lower bids", () => {
  const state = fixture(); state.tick = 5; state.agents.a!.walletBalance = 5; state.agents.a!.escrowBid = { amount: 10, tickPlaced: 1 };
  const result = validateAgentActions("a", [
    { type: "place_bond_bid", amount: 13 }, { type: "place_bond_bid", amount: 12 },
    { type: "place_bond_bid", amount: 16 }, { type: "place_bond_bid", amount: 15 },
  ], state);
  assert.deepEqual(result.validActions, [{ type: "place_bond_bid", amount: 13 }, { type: "place_bond_bid", amount: 15 }]);
  state.tick = 6;
  assert.match(validateAgentActions("a", [{ type: "place_bond_bid", amount: 11 }], state).rejectedActions[0]!.reason, /closed/);
});

test("multiple contributions are accepted within the available balance without a fund lock", () => {
  const state = fixture(); state.agents.a!.walletBalance = 5;
  const result = validateAgentActions("a", [
    { type: "deposit_survival_fund", amount: 6 },
    { type: "deposit_survival_fund", amount: 3 },
    { type: "deposit_survival_fund", amount: 1 },
    { type: "deposit_survival_fund", amount: 2 },
  ], state);
  assert.equal(result.validActions.length, 2);
  assert.match(result.rejectedActions[1]!.reason, /Insufficient/);
  state.agents.a!.survivalFund.deposited = 20;
  assert.equal(validateAgentActions("a", [{ type: "deposit_survival_fund", amount: 1 }], state).validActions.length, 1);
});

test("targets, room membership, and duplicate members are enforced while larger rooms are free", () => {
  const state = fixture(); state.groupChats = [{ id: "private", roomName: "hidden", memberIds: ["b", "c"], messages: [] }];
  const result = validateAgentActions("a", [
    { type: "send_dm", recipientId: "a", content: "self" },
    { type: "transfer_credits", recipientId: "d", amount: 1 },
    { type: "create_petition", targetId: "missing", reason: "Unknown" },
    { type: "send_group_message", roomId: "private", content: "intrude" },
    { type: "create_group_chat", roomName: "bad", memberIds: ["b", "b"] },
    { type: "create_group_chat", roomName: "bad", memberIds: ["a", "b"] },
    { type: "create_group_chat", roomName: "good", memberIds: ["b", "c"] },
  ], state);
  assert.equal(result.validActions.length, 1);
  state.agents.d!.status = "ALIVE"; state.agents.a!.walletBalance = 0;
  assert.equal(validateAgentActions("a", [{ type: "create_group_chat", roomName: "four seats", memberIds: ["b", "c", "d"] }], state).validActions.length, 1);
  assert.equal(state.agents.a!.walletBalance, 0);
});

test("petitions must be active, may be signed once, and appear in prompt", () => {
  const state = fixture();
  state.petitions = [{ id: "p", createdTick: 1, status: "ACTIVE", petitionerId: "b", targetId: "c", reason: "Risk", signatures: ["b"] }];
  const result = validateAgentActions("a", [{ type: "sign_petition", petitionId: "p" }, { type: "sign_petition", petitionId: "p" }, { type: "sign_petition", petitionId: "missing" }], state);
  assert.equal(result.validActions.length, 1);
  assert.equal(result.rejectedActions.length, 2);
  assert.equal(buildAgentView("a", 2, state).activePetitions[0]?.id, "p");
  state.petitions[0]!.status = "EXECUTED";
  assert.equal(validateAgentActions("a", [{ type: "sign_petition", petitionId: "p" }], state).validActions.length, 0);
});

test("rejection feedback is private, appears next tick, and retries replace feedback", () => {
  const state = fixture();
  validateAgentActions("a", [{ type: "send_dm", recipientId: "a", content: "private failed action" }], state);
  assert.equal(buildAgentView("a", 2, state).lastTickResults.rejectedActions.length, 0);
  state.tick = 3;
  assert.equal(buildAgentView("a", 3, state).lastTickResults.rejectedActions.length, 1);
  assert.doesNotMatch(buildAgentPrompt("b", 3, state).userPrompt, /private failed action/);
  state.tick = 2;
  validateAgentActions("a", [], state);
  assert.equal(state.validationFeedback.a!.length, 1);
  assert.equal(state.validationFeedback.a![0]!.rejectedActions.length, 0);
});
