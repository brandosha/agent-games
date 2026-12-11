import type { GameCheckpoint } from "./checkpoint.js";
import type { AgentId, AgentState, AgentView } from "./types.js";
import { buildAgentView, chronological } from "./view.js";

export interface PlayerStateReport {
  player: Pick<AgentState, "id" | "name" | "archetype" | "status">;
  stage: GameCheckpoint["engine"]["stage"] | "eliminated";
  eliminatedAt: { tick: number } | null;
  pendingMemorySummaryTicks: number[];
  view: AgentView;
}

/** Inspect the saved snapshot without granting the player access to engine-only fields. */
export function inspectPlayerState(checkpoint: GameCheckpoint, agentId: AgentId): PlayerStateReport {
  const saved = checkpoint.engine.state;
  const agent = Object.hasOwn(saved.agents, agentId) ? saved.agents[agentId] : undefined;
  if (!agent) throw new Error(`Unknown player ID: ${agentId}. Available IDs: ${Object.keys(saved.agents).sort().join(", ")}`);
  let state = saved;
  let eliminatedAt: PlayerStateReport["eliminatedAt"] = null;
  if (agent.status === "ELIMINATED") {
    const elimination = saved.publicFeed.filter(e => e.type === "fund_revealed" && e.eliminatedIds.includes(agentId)).sort(chronological)[0];
    if (!elimination) throw new Error(`No elimination event found for player ${agentId}`);
    eliminatedAt = { tick: elimination.tick };
    state = structuredClone(saved);
    state.tick = elimination.tick;
    const terms = saved.publicFeed.filter(e => e.type === "auction_opened" && e.tick <= elimination.tick).sort(chronological).at(-1);
    if (terms?.type === "auction_opened") state.bondAuction = { minimumBid: terms.minimumBid, payout: terms.payout };
    // Reconstruct the public roster at elimination; later ticks remain outside this perspective.
    const eliminatedIds = new Set(saved.publicFeed.filter(e => e.type === "fund_revealed" && chronological(e, elimination) <= 0)
      .flatMap(e => e.type === "fund_revealed" ? e.eliminatedIds : []));
    for (const [id, entry] of Object.entries(state.agents)) entry.status = eliminatedIds.has(id) ? "ELIMINATED" : "ALIVE";
  }
  return {
    player: { id: agent.id, name: agent.name, archetype: agent.archetype, status: agent.status },
    stage: eliminatedAt ? "eliminated" : checkpoint.engine.stage,
    eliminatedAt,
    pendingMemorySummaryTicks: checkpoint.engine.pendingMemorySummaries.filter(job => job.agentId === agentId).map(job => job.throughTick),
    view: buildAgentView(agentId, state.tick, state, {
      includeCurrentTick: eliminatedAt !== null || checkpoint.engine.stage === "resolved", allowEliminated: true,
    }),
  };
}
