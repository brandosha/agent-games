import { z } from "zod";
import { AgentActionSchema, AgentResponseSchema } from "./schema.js";
import type { EngineSnapshot } from "./engine.js";
import type { PromptPayload } from "./prompt.js";
import type { ModelRequestMetadata } from "./usage.js";

const int = z.number().int().nonnegative();
const stamp = { tick: z.number().int().positive(), preTick: z.boolean().optional(), sequence: int };
const rejectedActions = z.array(z.object({ action: AgentActionSchema, reason: z.string() }));
const actionOutcome = z.object({ tick: z.number().int().positive(), actionIndex: int, executionOrder: int,
  action: AgentActionSchema, status: z.enum(["executed", "rejected"]), reason: z.string().nullable(),
  walletBefore: int, walletAfter: int, creditsSpent: int, creditsReceived: int,
  roomId: z.string().nullable(), petitionId: z.string().nullable() });
const privateEvent = z.object({ ...stamp, kind: z.enum(["income", "bond_matured", "auction_won", "auction_refund", "asset_seizure"]),
  creditsDelta: z.number().int(), bondsDelta: z.number().int(), petitionId: z.string().nullable() });
const publicFeed = z.array(z.discriminatedUnion("type", [
  z.object({ ...stamp, type: z.literal("public_message"), senderId: z.string(), content: z.string() }),
  z.object({ ...stamp, type: z.literal("foreign_message"), content: z.string() }),
  z.object({ ...stamp, type: z.literal("auction_closed"), winningPrice: int }),
  z.object({ ...stamp, type: z.literal("auction_opened"), minimumBid: z.number().int().positive(), payout: z.number().int().positive() }),
  z.object({ ...stamp, type: z.literal("petition_created"), petitionId: z.string(), petitionerId: z.string(), targetId: z.string(), reason: z.string() }),
  z.object({ ...stamp, type: z.literal("petition_signed"), petitionId: z.string(), signerId: z.string() }),
  z.object({ ...stamp, type: z.literal("petition_executed"), petitionId: z.string(), petitionerId: z.string(), targetId: z.string(), creditsSeized: int, bondsSeized: int }),
  z.object({ ...stamp, type: z.literal("fund_revealed"), total: int, losingContribution: int.optional(), contributorIds: z.array(z.string()), eliminatedIds: z.array(z.string()) }),
]));

export interface PendingTurn {
  order: string[];
  prompts: Array<{ agentId: string; prompt: PromptPayload; response: z.infer<typeof AgentResponseSchema> | null }>;
}
export interface GameCheckpoint { version: 6; engine: EngineSnapshot; pendingTurn: PendingTurn | null }

export const GameCheckpointSchema: z.ZodType<GameCheckpoint> = z.object({
  version: z.literal(6),
  engine: z.object({
    version: z.literal(6), stage: z.enum(["ready", "prepared", "resolved"]), sequence: int,
    nextId: z.number().int().positive(), randomState: z.number().int().min(1).max(0xffffffff),
    responseLog: z.array(z.object({ agentId: z.string(), tick: z.number().int().positive(), response: AgentResponseSchema })),
    pendingMemorySummaries: z.array(z.object({ agentId: z.string(), throughTick: z.number().int().positive(), source: z.string() })),
    state: z.object({
      tick: z.number().int().positive(),
      startingBalances: z.record(z.string(), int),
      bondAuction: z.object({ minimumBid: z.number().int().positive(), payout: z.number().int().positive() }),
      agents: z.record(z.string(), z.object({
        id: z.string(), name: z.string(), archetype: z.string(), status: z.enum(["ALIVE", "ELIMINATED"]),
        walletBalance: int, holdsBond: z.boolean(), escrowBid: z.object({ amount: z.number().int().positive(), tickPlaced: z.number().int().positive() }).nullable(),
        survivalFund: z.object({ deposited: int }), memorySummary: z.string(), memoryThroughTick: int,
      })),
      publicFeed,
      directMessages: z.array(z.object({ ...stamp, senderId: z.string(), recipientId: z.string(), content: z.string() })),
      groupChats: z.array(z.object({ id: z.string(), roomName: z.string(), memberIds: z.array(z.string()),
        messages: z.array(z.object({ ...stamp, senderId: z.string(), content: z.string() })) })),
      transactions: z.array(z.object({ ...stamp, fromId: z.string(), toId: z.string(), amount: z.number().int().positive() })),
      petitions: z.array(z.object({ id: z.string(), petitionerId: z.string(), targetId: z.string(), reason: z.string(), signatures: z.array(z.string()),
        createdTick: z.number().int().positive(), status: z.enum(["ACTIVE", "EXECUTED", "EXPIRED"]) })),
      validationFeedback: z.record(z.string(), z.array(z.object({ tick: z.number().int().positive(), rejectedActions }))),
      actionHistory: z.record(z.string(), z.array(actionOutcome)),
      reasoningHistory: z.record(z.string(), z.array(z.object({ tick: z.number().int().positive(), reasoning: z.string() }))),
      privateEvents: z.record(z.string(), z.array(privateEvent)),
    }),
  }),
  pendingTurn: z.object({ order: z.array(z.string()), prompts: z.array(z.object({ agentId: z.string(),
    prompt: z.object({ systemPrompt: z.string(), userPrompt: z.string() }), response: AgentResponseSchema.nullable() })) }).nullable(),
}).superRefine((checkpoint, ctx) => {
  const { state } = checkpoint.engine;
  const ids = Object.keys(state.agents);
  if (ids.length < 2 || ids.some(id => !id || state.agents[id]!.id !== id)) {
    ctx.addIssue({ code: "custom", message: "Invalid agent roster" });
  }
  if (Object.keys(state.startingBalances).length !== ids.length || ids.some(id => !Object.hasOwn(state.startingBalances, id))) {
    ctx.addIssue({ code: "custom", message: "Starting balance assignments must match the roster" });
  }
  const pending = checkpoint.pendingTurn;
  for (const job of checkpoint.engine.pendingMemorySummaries) {
    if (!Object.hasOwn(state.agents, job.agentId) || job.throughTick > state.tick || job.throughTick % 10 !== 0) {
      ctx.addIssue({ code: "custom", message: "Invalid pending memory summary" });
    }
  }
  if (!pending) return;
  const alive = ids.filter(id => state.agents[id]!.status === "ALIVE");
  if (checkpoint.engine.stage !== "prepared" || pending.order.length !== alive.length ||
    new Set(pending.order).size !== alive.length || pending.order.some(id => !alive.includes(id)) ||
    pending.prompts.length !== pending.order.length || pending.prompts.some((p, i) => p.agentId !== pending.order[i])) {
    ctx.addIssue({ code: "custom", message: "Pending turn does not match the prepared tick" });
  }
});

export interface ModelCall {
  metadata?: ModelRequestMetadata;
  id: string;
  agentId: string;
  tick: number;
  prompt: PromptPayload;
  status: "pending" | "completed" | "stopped" | "error";
  response: unknown;
  error: string | null;
  kind: "turn" | "memory_summary";
}
export interface GameStore {
  load(): GameCheckpoint | null;
  save(checkpoint: GameCheckpoint, call?: ModelCall): void;
}
