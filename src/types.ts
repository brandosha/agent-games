import type { AgentAction } from "./schema.js";

export type AgentId = string;
export interface EventStamp { tick: number; sequence: number; preTick?: boolean | undefined }
export interface AgentState {
  id: AgentId;
  name: string;
  archetype: string;
  status: "ALIVE" | "ELIMINATED";
  walletBalance: number;
  holdsBond: boolean;
  escrowBid: { amount: number; tickPlaced: number } | null;
  survivalFund: { deposited: number };
  memorySummary: string;
  memoryThroughTick: number;
}
export interface ActionOutcome {
  tick: number;
  actionIndex: number;
  executionOrder: number;
  action: AgentAction;
  status: "executed" | "rejected";
  reason: string | null;
  walletBefore: number;
  walletAfter: number;
  creditsSpent: number;
  creditsReceived: number;
  roomId: string | null;
  petitionId: string | null;
}
export interface ReasoningEntry { tick: number; reasoning: string }
export interface PrivateLedgerEvent extends EventStamp {
  kind: "income" | "bond_matured" | "auction_won" | "auction_refund" | "asset_seizure";
  creditsDelta: number;
  bondsDelta: number;
  petitionId: string | null;
}
export type PublicEvent = EventStamp & (
  | { type: "public_message"; senderId: AgentId; content: string }
  | { type: "foreign_message"; content: string }
  | { type: "auction_closed"; winningPrice: number }
  | { type: "auction_opened"; minimumBid: number; payout: number }
  | { type: "petition_created"; petitionId: string; petitionerId: AgentId; targetId: AgentId; reason: string }
  | { type: "petition_signed"; petitionId: string; signerId: AgentId }
  | { type: "petition_executed"; petitionId: string; petitionerId: AgentId; targetId: AgentId; creditsSeized: number; bondsSeized: number }
  | { type: "fund_revealed"; total: number; losingContribution?: number | undefined; contributorIds: AgentId[]; eliminatedIds: AgentId[] }
);
export interface DirectMessage extends EventStamp { senderId: AgentId; recipientId: AgentId; content: string }
export interface GroupMessage extends EventStamp { senderId: AgentId; content: string }
export interface GroupChatView {
  id: string;
  roomName: string;
  memberIds: AgentId[];
  messages: GroupMessage[];
}
export interface Transaction extends EventStamp { fromId: AgentId; toId: AgentId; amount: number }
export interface PetitionView { id: string; petitionerId: AgentId; targetId: AgentId; reason: string; signatures: AgentId[] }
export interface Petition extends PetitionView { createdTick: number; status: "ACTIVE" | "EXECUTED" | "EXPIRED" }
export interface ValidationResult {
  validActions: AgentAction[];
  rejectedActions: Array<{ action: AgentAction; reason: string }>;
}
export interface ValidationFeedback { tick: number; rejectedActions: ValidationResult["rejectedActions"] }
export interface GameState {
  tick: number;
  startingBalances: Record<AgentId, number>;
  bondAuction: { minimumBid: number; payout: number };
  agents: Record<AgentId, AgentState>;
  publicFeed: PublicEvent[];
  directMessages: DirectMessage[];
  groupChats: GroupChatView[];
  transactions: Transaction[];
  petitions: Petition[];
  /** Private feedback, keyed by the receiving agent. */
  validationFeedback: Record<AgentId, ValidationFeedback[]>;
  actionHistory: Record<AgentId, ActionOutcome[]>;
  reasoningHistory: Record<AgentId, ReasoningEntry[]>;
  privateEvents: Record<AgentId, PrivateLedgerEvent[]>;
}
export interface TickSummary {
  publicFeed: PublicEvent[];
  activePetitions: PetitionView[];
  incomingTransfers: Transaction[];
  privateDms: DirectMessage[];
  groupChats: GroupChatView[];
  rejectedActions: ValidationResult["rejectedActions"];
  actionOutcomes: ActionOutcome[];
  privateEvents: PrivateLedgerEvent[];
}
export interface AgentView {
  startingBalances: Record<AgentId, number>;
  bondAuction: { minimumBid: number; payout: number };
  clock: {
    tick: number;
    phaseName: "Dawn" | "Morning" | "Midday" | "Evening" | "Midnight";
    aliveIds: AgentId[];
    eliminatedIds: AgentId[];
    petitionMajority: number;
  };
  self: Pick<AgentState, "id" | "walletBalance" | "holdsBond" | "escrowBid" | "survivalFund" | "memorySummary" | "memoryThroughTick">;
  publicFeed: PublicEvent[];
  activePetitions: PetitionView[];
  privateDms: DirectMessage[];
  groupChats: GroupChatView[];
  ownTransactions: Transaction[];
  lastTickResults: TickSummary;
  actionHistory: ActionOutcome[];
  reasoningHistory: ReasoningEntry[];
  privateEvents: PrivateLedgerEvent[];
}
