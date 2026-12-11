import { GameEngine } from "./engine.js";
import { buildAgentPrompt, type PromptPayload, type PromptOptions } from "./prompt.js";
import type { AgentId } from "./types.js";
import { randomUUID } from "node:crypto";
import { AgentResponseSchema } from "./schema.js";
import { GameCheckpointSchema, type GameStore, type ModelCall, type PendingTurn } from "./checkpoint.js";
import { buildMemorySummaryPrompt, MemorySummarySchema, type MemorySummarizer } from "./memory.js";
import type { ModelUsageContext, ModelUsageSummary } from "./usage.js";

export interface ModelContext extends ModelUsageContext { agentId: AgentId; tick: number }
export interface ModelClient {
  readonly promptOptions?: PromptOptions;
  /** Return null to stop without resolving the tick, after other in-flight queries settle. */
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
  if (saved && JSON.stringify(GameCheckpointSchema.parse({ version: 6, engine: engine.snapshot(), pendingTurn: null }).engine) !== JSON.stringify(saved.engine)) {
    throw new Error("Engine does not match saved game; restore it with GameEngine.fromSnapshot before continuing");
  }
  let pendingTurn: PendingTurn | null = saved?.pendingTurn ?? null;
  const save = (call?: ModelCall) => {
    if (options.store) options.store.save({ version: 6, engine: engine.snapshot(), pendingTurn }, call);
  };
  if (!saved) save();
  const summarize = options.memorySummarizer ?? client.summarize?.bind(client);
  const drainSummaries = async () => {
    while (summarize) {
      // Different players can summarize independently. A player's later interval
      // must wait for their earlier cumulative memory to complete.
      const earliestByPlayer = new Map<string, typeof engine.pendingMemorySummaries[number]>();
      for (const job of engine.pendingMemorySummaries) {
        if (job.throughTick > maxTicks) continue;
        const previous = earliestByPlayer.get(job.agentId);
        if (!previous || job.throughTick < previous.throughTick) earliestByPlayer.set(job.agentId, job);
      }
      if (earliestByPlayer.size === 0) return;
      const outcomes = await Promise.allSettled([...earliestByPlayer.values()].map(async job => {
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
      }));
      const failure = outcomes.find(outcome => outcome.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    }
  };
  const result = (reason: LoopResult["reason"]): LoopResult => ({ reason, resolvedTicks, promptsSent, winnerId: engine.winnerId, summariesGenerated });
  await drainSummaries();
  while (!engine.finished && engine.nextTick <= maxTicks) {
    if (!engine.isTickPrepared) { engine.beginTick(); save(); }
    const { tick } = engine.state;
    if (!pendingTurn) {
      const order = engine.shuffledAgentIds();
      pendingTurn = { order, prompts: order.map(agentId => ({ agentId, prompt: buildAgentPrompt(agentId, tick, engine.state, client.promptOptions), response: null })) };
      save();
    } else {
      // Include newly injected messages and current private state without discarding collected responses.
      let refreshed = false;
      for (const entry of pendingTurn.prompts) {
        const prompt = buildAgentPrompt(entry.agentId, tick, engine.state, client.promptOptions);
        if (entry.prompt.systemPrompt !== prompt.systemPrompt || entry.prompt.userPrompt !== prompt.userPrompt) {
          entry.prompt = prompt;
          refreshed = true;
        }
      }
      if (refreshed) save();
    }
    const unanswered = pendingTurn.prompts.filter(entry => entry.response === null);
    // The console preview deliberately prints just one prompt without model requests.
    const batch = client instanceof ConsoleMockClient ? unanswered.slice(0, 1) : unanswered;
    const outcomes = await Promise.allSettled(batch.map(async entry => {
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
      return response;
    }));
    // Wait for every request, including after a failure, so late successes are
    // checkpointed before callers close the store or retry the pending tick.
    // Resolution order remains the saved shuffled order, not completion order.
    const failure = outcomes.find(outcome => outcome.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    if (outcomes.some(outcome => outcome.status === "fulfilled" && outcome.value === null)) return result("client_stopped");
    const submissions = new Map(pendingTurn.prompts.map(entry => [entry.agentId, entry.response]));
    engine.resolveTick(submissions, pendingTurn.order);
    pendingTurn = null;
    save();
    resolvedTicks++;
    await drainSummaries();
  }
  return result(engine.finished ? "game_over" : "tick_limit");
}
