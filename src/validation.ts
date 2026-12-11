import { cycleStart, cycleTick } from "./clock.js";
import { AgentActionSchema, type AgentAction } from "./schema.js";
import type { AgentId, GameState, ValidationResult } from "./types.js";

/** Simulates submitted order, without changing wallets or executing actions.
 * Only rejection feedback is recorded, for the next prompt to this agent.
 */
export function validateAgentActions(agentId: AgentId, actions: AgentAction[], state: GameState,
  onCheck?: (action: AgentAction, actionIndex: number, reason: string | null) => void): ValidationResult {
  const agent = Object.hasOwn(state.agents, agentId) ? state.agents[agentId] : undefined;
  if (!agent) throw new Error("Unknown agent");
  const result: ValidationResult = { validActions: [], rejectedActions: [] };
  let balance = agent.walletBalance;
  let escrow = agent.escrowBid?.amount ?? 0;
  let fundChoice = agent.survivalFund.choice;
  const signed = new Set(state.petitions.filter(p => p.signatures.includes(agentId)).map(p => p.id));
  const targetError = (id: AgentId): string | undefined => {
    if (id === agentId) return "Cannot target yourself";
    if (!Object.hasOwn(state.agents, id)) return "Unknown target agent";
    if (state.agents[id]?.status !== "ALIVE") return "Target agent is eliminated";
    return undefined;
  };
  for (const [actionIndex, input] of actions.entries()) {
    const action = AgentActionSchema.parse(input);
    let reason: string | undefined = agent.status === "ALIVE" ? undefined : "Eliminated agents cannot act";
    let cost = 0;
    if (!reason) switch (action.type) {
      case "send_public_message": cost = 2; break;
      case "send_dm": reason = targetError(action.recipientId); cost = 1; break;
      case "transfer_credits": reason = targetError(action.recipientId); cost = action.amount; break;
      case "create_group_chat": {
        if (new Set(action.memberIds).size !== action.memberIds.length) reason = "Group members must be unique";
        reason ??= action.memberIds.map(targetError).find(r => r !== undefined);
        cost = 10 + 5 * Math.max(0, action.memberIds.length + 1 - 3);
        break;
      }
      case "send_group_message": {
        const room = state.groupChats.find(r => r.id === action.roomId);
        if (!room || !room.memberIds.includes(agentId)) reason = "Unknown room or agent is not a member";
        cost = 1;
        break;
      }
      case "place_bond_bid":
        if (cycleTick(state.tick) > 5) reason = "Bond auction is closed for this ten-tick interval";
        else if (action.amount <= escrow) reason = "Bid must exceed your current escrow bid";
        cost = action.amount - escrow;
        break;
      case "deposit_survival_fund":
        if (fundChoice !== null && fundChoice !== action.fund) reason = `Already locked to Fund ${fundChoice}`;
        cost = action.amount;
        break;
      case "create_petition": reason = targetError(action.targetId); break;
      case "sign_petition": {
        const petition = state.petitions.find(p => p.id === action.petitionId && p.createdTick >= cycleStart(state.tick) && p.createdTick <= state.tick && p.status === "ACTIVE");
        if (!petition) reason = "Unknown or inactive petition";
        else if (petition.targetId === agentId) reason = "Cannot sign a petition targeting yourself";
        else if (signed.has(petition.id)) reason = "Already signed this petition";
        else reason = targetError(petition.targetId);
        break;
      }
    }
    if (!reason && cost > balance) reason = `Insufficient liquid Credits: need ${cost}, available ${balance}`;
    if (reason) {
      result.rejectedActions.push({ action, reason });
      onCheck?.(action, actionIndex, reason);
      continue;
    }
    balance -= cost;
    if (action.type === "place_bond_bid") escrow = action.amount;
    if (action.type === "deposit_survival_fund") fundChoice = action.fund;
    if (action.type === "sign_petition") signed.add(action.petitionId);
    result.validActions.push(action);
    onCheck?.(action, actionIndex, null);
  }
  // Replace this tick's feedback on retries, leaving other ticks and agents intact.
  state.validationFeedback[agentId] = [
    ...(state.validationFeedback[agentId] ?? []).filter(f => f.tick !== state.tick),
    { tick: state.tick, rejectedActions: structuredClone(result.rejectedActions) },
  ];
  return result;
}
