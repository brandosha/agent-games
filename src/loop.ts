import { GameEngine } from "./engine.js";
import { buildAgentPrompt, type PromptPayload } from "./prompt.js";
import type { AgentId } from "./types.js";
import { randomUUID } from "node:crypto";
import { AgentResponseSchema } from "./schema.js";
import { GameCheckpointSchema, type GameStore, type ModelCall, type PendingTurn } from "./checkpoint.js";
import { buildMemorySummaryPrompt, MemorySummarySchema, type MemorySummarizer } from "./memory.js";
import type { ModelUsageContext, ModelUsageSummary } from "./usage.js";

export interface ModelContext extends ModelUsageContext { agentId: AgentId; tick: number }
export interface ModelClient {
  /** Return null to stop cleanly without resolving the current tick. */
  generate(prompt: PromptPayload, context: ModelContext): Promise<unknown>;
  summarize?: MemorySummarizer;
}

/** Retains unusable model output in the private audit log while leaving the turn pending. */
export class ModelOutputError extends Error {
  constructor(message: string, readonly response: unknown) { super(message); this.name = "ModelOutputError"; }
}

/** Console-only API stand-in. Returning null stops the loop after this first prompt. */
export class ConsoleMockClient implements ModelClient {
  constructor(private readonly print: (text: string) => void = console.log) {}
  async generate(prompt: PromptPayload, context: ModelContext): Promise<null> {
    this.print(`=== MOCK MODEL: ${context.agentId} / TICK ${context.tick} ===\n\n=== SYSTEM PROMPT ===\n${prompt.systemPrompt}\n\n=== USER PROMPT ===\n${prompt.userPrompt}`);
    return null;
  }
}

export interface LoopResult {
  reason: "client_stopped" | "game_over" | "tick_limit";
  resolvedTicks: number;
  promptsSent: number;
  winnerId: AgentId | null;
  summariesGenerated: number;
}

export async function runGame(engine: GameEngine, client: ModelClient, options: { maxTicks?: number; store?: GameStore; memorySummarizer?: MemorySummarizer; usageSummary?: ModelUsageSummary } = {}): Promise<LoopResult> {
  const maxTicks = options.maxTicks ?? Infinity;
  if (!(maxTicks > 0) || (maxTicks !== Infinity && !Number.isSafeInteger(maxTicks))) throw new Error("maxTicks must be a positive integer");
  let resolvedTicks = 0, promptsSent = 0, summariesGenerated = 0;
  const saved = options.store?.load();
  if (saved && JSON.stringify(GameCheckpointSchema.parse({ version: 4, engine: engine.snapshot(), pendingTurn: null }).engine) !== JSON.stringify(saved.engine)) {
    throw new Error("Engine does not match saved game; restore it with GameEngine.fromSnapshot before continuing");
  }
  let pendingTurn: PendingTurn | null = saved?.pendingTurn ?? null;
  const save = (call?: ModelCall) => {
    if (options.store) options.store.save({ version: 4, engine: engine.snapshot(), pendingTurn }, call);
  };
  if (!saved) save();
  const summarize = options.memorySummarizer ?? client.summarize?.bind(client);
  const drainSummaries = async () => {
    while (summarize && engine.pendingMemorySummaries.length > 0) {
      const job = engine.pendingMemorySummaries[0]!;
      if (job.throughTick > maxTicks) return;
      const prompt = buildMemorySummaryPrompt(job, engine.state.agents[job.agentId]!.memorySummary);
      const call: ModelCall = { id: randomUUID(), agentId: job.agentId, tick: job.throughTick, prompt,
        kind: "memory_summary", status: "pending", response: null, error: null };
      save(call);
      try {
        const raw = await summarize(prompt, { agentId: job.agentId, tick: job.throughTick,
          reportMetadata: metadata => { call.metadata = metadata; } });
        call.response = raw;
        const parsed = MemorySummarySchema.parse(raw);
        engine.completeMemorySummary(job, parsed);
      } catch (error) {
        if (error instanceof ModelOutputError) call.response = error.response;
        call.status = "error";
        call.error = error instanceof Error ? error.message : String(error);
        options.usageSummary?.record(call.metadata);
        save(call);
        throw error;
      }
      call.status = "completed";
      options.usageSummary?.record(call.metadata);
      save(call);
      summariesGenerated++;
    }
  };
  const result = (reason: LoopResult["reason"]): LoopResult => ({ reason, resolvedTicks, promptsSent, winnerId: engine.winnerId, summariesGenerated });
  await drainSummaries();
  while (!engine.finished && engine.nextTick <= maxTicks) {
    if (!engine.isTickPrepared) { engine.beginTick(); save(); }
    const { tick } = engine.state;
    if (!pendingTurn) {
      const order = engine.shuffledAgentIds();
      pendingTurn = { order, prompts: order.map(agentId => ({ agentId, prompt: buildAgentPrompt(agentId, tick, engine.state), response: null })) };
      save();
    } else {
      // Include newly injected messages and current private state without discarding collected responses.
      let refreshed = false;
      for (const entry of pendingTurn.prompts) {
        const prompt = buildAgentPrompt(entry.agentId, tick, engine.state);
        if (entry.prompt.systemPrompt !== prompt.systemPrompt || entry.prompt.userPrompt !== prompt.userPrompt) {
          entry.prompt = prompt;
          refreshed = true;
        }
      }
      if (refreshed) save();
    }
    for (const entry of pendingTurn.prompts) {
      if (entry.response !== null) continue;
      const { agentId, prompt } = entry;
      const call: ModelCall = { id: randomUUID(), agentId, tick, prompt, kind: "turn", status: "pending", response: null, error: null };
      save(call);
      promptsSent++;
      let response: unknown;
      try {
        response = await client.generate(prompt, { agentId, tick,
          reportMetadata: metadata => { call.metadata = metadata; } });
        call.response = response;
        if (response !== null) entry.response = AgentResponseSchema.parse(response);
      } catch (error) {
        if (error instanceof ModelOutputError) call.response = error.response;
        call.status = "error";
        call.error = error instanceof Error ? error.message : String(error);
        options.usageSummary?.record(call.metadata);
        save(call);
        throw error;
      }
      call.status = response === null ? "stopped" : "completed";
      options.usageSummary?.record(call.metadata);
      save(call);
      if (response === null) return result("client_stopped");
    }
    const submissions = new Map(pendingTurn.prompts.map(entry => [entry.agentId, entry.response]));
    engine.resolveTick(submissions, pendingTurn.order);
    pendingTurn = null;
    save();
    resolvedTicks++;
    await drainSummaries();
  }
  return result(engine.finished ? "game_over" : "tick_limit");
}
