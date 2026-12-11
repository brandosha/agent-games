import { AgentActionSchema } from "./schema.js";
import type { AgentId, AgentView, EventStamp, GameState, PetitionView, PublicEvent } from "./types.js";
import { cycleStart } from "./clock.js";

const phases = ["Dawn", "Morning", "Midday", "Evening", "Midnight"] as const;
const stamp = (e: EventStamp): EventStamp => ({ tick: e.tick, sequence: e.sequence, ...(e.preTick === undefined ? {} : { preTick: e.preTick }) });
export const chronological = (a: EventStamp, b: EventStamp): number =>
  a.tick - b.tick || Number(b.preTick ?? false) - Number(a.preTick ?? false) || a.sequence - b.sequence;

// Reconstruct every public variant explicitly. Never spread engine records into a prompt.
function publicEvent(e: PublicEvent): PublicEvent {
  const s = stamp(e);
  switch (e.type) {
    case "public_message": return { ...s, type: e.type, senderId: e.senderId, content: e.content };
    case "foreign_message": return { ...s, type: e.type, content: e.content };
    case "auction_closed": return { ...s, type: e.type, winningPrice: e.winningPrice };
    case "auction_opened": return { ...s, type: e.type, minimumBid: e.minimumBid, payout: e.payout };
    case "petition_created": return { ...s, type: e.type, petitionId: e.petitionId, petitionerId: e.petitionerId, targetId: e.targetId, reason: e.reason };
    case "petition_signed": return { ...s, type: e.type, petitionId: e.petitionId, signerId: e.signerId };
    case "petition_executed": return { ...s, type: e.type, petitionId: e.petitionId, petitionerId: e.petitionerId, targetId: e.targetId, creditsSeized: e.creditsSeized, bondsSeized: e.bondsSeized };
    case "fund_revealed": return { ...s, type: e.type, total: e.total,
      ...(e.losingContribution === undefined ? {} : { losingContribution: e.losingContribution }), contributorIds: [...e.contributorIds], eliminatedIds: [...e.eliminatedIds] };
    default: throw new Error("Unknown public event type");
  }
}

export function buildAgentView(agentId: AgentId, tick: number, state: GameState,
  options: { includeCurrentTick?: boolean; allowEliminated?: boolean } = {}): AgentView {
  if (!Number.isSafeInteger(tick) || tick < 1) {
    throw new Error("Expected a positive integer tick");
  }
  if (state.tick !== tick) throw new Error("Prompt clock must match GameState");
  const agent = Object.hasOwn(state.agents, agentId) ? state.agents[agentId] : undefined;
  if (!agent || (agent.status !== "ALIVE" && !options.allowEliminated)) throw new Error("Prompt requires a living agent");
  const start = cycleStart(tick);
  const historyStart = Math.min(start, agent.memoryThroughTick + 1);
  const historyVisible = (e: { tick: number }) => e.tick >= historyStart && (e.tick < tick || (options.includeCurrentTick === true && e.tick === tick));
  const prior = (e: EventStamp) => e.tick >= start && (e.tick < tick || (e.tick === tick && (options.includeCurrentTick === true || e.preTick === true)));
  const previous = (e: { tick: number; preTick?: boolean | undefined }) => options.includeCurrentTick === true
    ? e.tick === tick
    : (e.tick === tick - 1 && e.preTick !== true) || (e.tick === tick && e.preTick === true);
  const aliveIds = Object.keys(state.agents).filter(id => state.agents[id]?.status === "ALIVE").sort();
  const eliminatedIds = Object.keys(state.agents).filter(id => state.agents[id]?.status === "ELIMINATED").sort();
  const publicFeed = state.publicFeed.filter(e => prior(e) ||
    (e.type === "fund_revealed" && e.tick === start - 1)).map(publicEvent).sort(chronological);
  const activePetitions: PetitionView[] = state.petitions
    .filter(p => p.createdTick >= start && p.createdTick <= tick && p.status === "ACTIVE")
    .map(p => ({ id: p.id, petitionerId: p.petitionerId, targetId: p.targetId, reason: p.reason, signatures: [...p.signatures] }));
  const privateDms = state.directMessages.filter(e => prior(e) && (e.senderId === agentId || e.recipientId === agentId))
    .map(e => ({ ...stamp(e), senderId: e.senderId, recipientId: e.recipientId, content: e.content })).sort(chronological);
  const groupChats = state.groupChats.filter(r => r.memberIds.includes(agentId)).map(r => ({
    id: r.id, roomName: r.roomName, memberIds: [...r.memberIds],
    messages: r.messages.filter(prior).map(e => ({ ...stamp(e), senderId: e.senderId, content: e.content })).sort(chronological),
  }));
  const ownTransactions = state.transactions.filter(e => prior(e) && (e.fromId === agentId || e.toId === agentId))
    .map(e => ({ ...stamp(e), fromId: e.fromId, toId: e.toId, amount: e.amount })).sort(chronological);
  const rejectedActions = (state.validationFeedback[agentId] ?? []).filter(previous)
    .flatMap(f => f.rejectedActions.map(r => ({ action: AgentActionSchema.parse(r.action), reason: r.reason })));
  const actionHistory = (state.actionHistory[agentId] ?? []).filter(historyVisible).map(e => ({
    tick: e.tick, actionIndex: e.actionIndex, executionOrder: e.executionOrder, action: AgentActionSchema.parse(e.action),
    status: e.status, reason: e.reason, walletBefore: e.walletBefore, walletAfter: e.walletAfter,
    creditsSpent: e.creditsSpent, creditsReceived: e.creditsReceived, roomId: e.roomId, petitionId: e.petitionId,
  })).sort((a, b) => a.tick - b.tick || a.executionOrder - b.executionOrder);
  const reasoningHistory = (state.reasoningHistory[agentId] ?? []).filter(e => e.tick >= Math.min(historyStart, tick - 1)
    && (e.tick < tick || (options.includeCurrentTick === true && e.tick === tick)))
    .map(e => ({ tick: e.tick, reasoning: e.reasoning })).sort((a, b) => a.tick - b.tick);
  const privateEvents = (state.privateEvents[agentId] ?? []).filter(e => historyVisible(e) || (e.tick === tick && e.preTick === true))
    .map(e => ({ ...stamp(e), kind: e.kind, creditsDelta: e.creditsDelta, bondsDelta: e.bondsDelta, petitionId: e.petitionId })).sort(chronological);
  return {
    startingBalances: Object.fromEntries(Object.keys(state.agents).map(id => [id, state.startingBalances[id]!])),
    bondAuction: { minimumBid: state.bondAuction.minimumBid, payout: state.bondAuction.payout },
    clock: { tick, phaseName: phases[(tick - 1) % 5]!, aliveIds, eliminatedIds, petitionMajority: Math.floor(aliveIds.length / 2) + 1 },
    self: { id: agentId, walletBalance: agent.walletBalance, holdsBond: agent.holdsBond,
      escrowBid: agent.escrowBid === null ? null : { amount: agent.escrowBid.amount, tickPlaced: agent.escrowBid.tickPlaced },
      survivalFund: { deposited: agent.survivalFund.deposited }, memorySummary: agent.memorySummary, memoryThroughTick: agent.memoryThroughTick },
    publicFeed, activePetitions, privateDms, groupChats, ownTransactions,
    actionHistory, reasoningHistory, privateEvents,
    lastTickResults: {
      publicFeed: publicFeed.filter(previous), activePetitions,
      incomingTransfers: ownTransactions.filter(e => previous(e) && e.toId === agentId),
      privateDms: privateDms.filter(e => previous(e) && e.recipientId === agentId),
      groupChats: groupChats.map(r => ({ ...r, messages: r.messages.filter(e => previous(e) && e.senderId !== agentId) })).filter(r => r.messages.length > 0),
      rejectedActions,
      actionOutcomes: actionHistory.filter(previous), privateEvents: privateEvents.filter(previous),
    },
  };
}
