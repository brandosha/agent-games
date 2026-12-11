import { z } from "zod";

export const AgentActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("send_public_message"), content: z.string().min(1).max(400) }),
  z.object({ type: z.literal("send_dm"), recipientId: z.string(), content: z.string().min(1).max(400) }),
  z.object({ type: z.literal("create_group_chat"), roomName: z.string().min(1).max(40), memberIds: z.array(z.string()).min(1) }),
  z.object({ type: z.literal("send_group_message"), roomId: z.string(), content: z.string().min(1).max(400) }),
  z.object({ type: z.literal("transfer_credits"), recipientId: z.string(), amount: z.number().int().positive() }),
  z.object({ type: z.literal("place_bond_bid"), amount: z.number().int().positive() }),
  z.object({ type: z.literal("create_petition"), targetId: z.string(), reason: z.string().min(1).max(200) }),
  z.object({ type: z.literal("sign_petition"), petitionId: z.string() }),
  z.object({ type: z.literal("deposit_survival_fund"), fund: z.enum(["A", "B"]), amount: z.number().int().positive() }),
]);

export const AgentResponseSchema = z.object({
  reasoning: z.string().describe("Private strategy summary: explain your decisions and any skipped actions."),
  actions: z.array(AgentActionSchema).describe("Ordered list of actions to execute this tick. May be empty."),
});

export type AgentAction = z.infer<typeof AgentActionSchema>;
export type AgentResponse = z.infer<typeof AgentResponseSchema>;
