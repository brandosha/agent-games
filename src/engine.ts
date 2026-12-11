import { cycleTick } from "./clock.js";
import { STARTING_CREDITS, MIN_SURVIVAL_DEPOSIT } from "./rules.js";
import { createMemorySummaryJob, MemorySummarySchema, type MemorySummaryJob } from "./memory.js";
import { AgentResponseSchema, type AgentAction, type AgentResponse } from "./schema.js";
import { validateAgentActions } from "./validation.js";
import type { ActionOutcome, AgentId, AgentState, EventStamp, GameState, PrivateLedgerEvent, PublicEvent, ValidationResult } from "./types.js";
import { randomInt } from "node:crypto";

export interface AgentDefinition { id: AgentId; name: string; archetype: string }
export interface EngineOptions {
  agents?: AgentDefinition[];
  random?: () => number;
  seed?: number;
}
export interface EngineSnapshot {
  version: 4;
  state: GameState;
  responseLog: GameEngine["responseLog"];
  stage: "ready" | "prepared" | "resolved";
  sequence: number;
  nextId: number;
  randomState: number;
  pendingMemorySummaries: MemorySummaryJob[];
}
export const DEFAULT_AGENTS: AgentDefinition[] = [
  ["alex", "Alex", "Build trust and negotiate broad coalitions."],
  ["maya", "Maya", "Track incentives and make evidence-based decisions."],
  ["jordan", "Jordan", "Trade information and negotiate profitable exchanges."],
  ["sam", "Sam", "Question promises and minimize exposure to betrayal."],
  ["nina", "Nina", "Coordinate groups and mobilize petition majorities."],
  ["leo", "Leo", "Adapt quickly when alliances and incentives change."],
  ["claire", "Claire", "Preserve liquidity and spend deliberately."],
  ["owen", "Owen", "Take calculated risks for decisive advantages."],
  ["elena", "Elena", "Build durable partnerships while protecting your survival."],
  ["marcus", "Marcus", "Use discretion and strategic misdirection to gain influence."],
].map(([id, name, archetype]) => ({ id: id!, name: name!, archetype: archetype! }));

const priority = (action: AgentAction): number => {
  switch (action.type) {
    case "deposit_survival_fund": return 1;
    case "place_bond_bid": return 2;
    case "create_petition": case "sign_petition": return 3;
    default: return 0;
  }
};

export class GameEngine {
  readonly state: GameState;
  /** Private documentary log. Never passed to buildAgentPrompt. */
  readonly responseLog: Array<{ agentId: AgentId; tick: number; response: AgentResponse }> = [];
  readonly pendingMemorySummaries: MemorySummaryJob[] = [];
  private stage: "ready" | "prepared" | "resolved" = "ready";
  private sequence = 0;
  private nextId = 1;
  private readonly random: () => number;
  private randomState: number;
  private readonly customRandom: boolean;

  constructor(options: EngineOptions = {}) {
    const definitions = options.agents ?? DEFAULT_AGENTS;
    if (definitions.length < 2 || definitions.some(a => !a.id) || new Set(definitions.map(a => a.id)).size !== definitions.length) {
      throw new Error("Provide at least two agents with unique nonempty IDs");
    }
    this.randomState = options.seed ?? randomInt(1, 0x100000000);
    if (!Number.isInteger(this.randomState) || this.randomState < 1 || this.randomState > 0xffffffff) throw new Error("seed must be an integer in 1..4294967295");
    this.customRandom = options.random !== undefined;
    this.random = options.random ?? (() => {
      let value = this.randomState;
      value ^= value << 13;
      value ^= value >>> 17;
      value ^= value << 5;
      this.randomState = value >>> 0;
      return this.randomState / 0x100000000;
    });
    this.state = {
      tick: 1,
      agents: Object.fromEntries(definitions.map(a => [a.id, { ...a, status: "ALIVE", walletBalance: STARTING_CREDITS,
        holdsBond: false, escrowBid: null, survivalFund: { choice: null, deposited: 0 }, memorySummary: "", memoryThroughTick: 0 } satisfies AgentState])),
      publicFeed: [], directMessages: [], groupChats: [], transactions: [], petitions: [], validationFeedback: Object.create(null) as GameState["validationFeedback"],
      actionHistory: {}, reasoningHistory: {}, privateEvents: {},
    };
  }

  snapshot(): EngineSnapshot {
    if (this.customRandom) throw new Error("Cannot save a custom random callback; use the seed option for resumable games");
    return structuredClone({ version: 4, state: this.state, responseLog: this.responseLog,
      stage: this.stage, sequence: this.sequence, nextId: this.nextId, randomState: this.randomState,
      pendingMemorySummaries: this.pendingMemorySummaries });
  }

  static fromSnapshot(snapshot: EngineSnapshot): GameEngine {
    if (snapshot.version !== 4) throw new Error("Unsupported engine snapshot version");
    const engine = new GameEngine({ agents: Object.values(snapshot.state.agents), seed: snapshot.randomState });
    Object.assign(engine.state, structuredClone(snapshot.state));
    engine.responseLog.push(...structuredClone(snapshot.responseLog));
    engine.stage = snapshot.stage;
    engine.sequence = snapshot.sequence;
    engine.nextId = snapshot.nextId;
    engine.pendingMemorySummaries.push(...structuredClone(snapshot.pendingMemorySummaries));
    return engine;
  }

  get aliveIds(): AgentId[] { return Object.keys(this.state.agents).filter(id => this.state.agents[id]!.status === "ALIVE"); }
  get finished(): boolean { return this.aliveIds.length <= 1; }
  get winnerId(): AgentId | null { return this.aliveIds.length === 1 ? this.aliveIds[0]! : null; }
  get isTickPrepared(): boolean { return this.stage === "prepared"; }
  /** The next unresolved tick; a prepared tick has not yet been completed. */
  get nextTick(): number { return this.state.tick + Number(this.stage === "resolved"); }

  completeMemorySummary(job: MemorySummaryJob, raw: unknown): void {
    const index = this.pendingMemorySummaries.findIndex(p =>
      p.agentId === job.agentId && p.throughTick === job.throughTick && p.source === job.source);
    if (index < 0) throw new Error("Memory summary job is not pending");
    if (this.pendingMemorySummaries.some(p => p.agentId === job.agentId && p.throughTick < job.throughTick)) {
      throw new Error("Older memory summaries for this player must complete first");
    }
    const { summary } = MemorySummarySchema.parse(raw);
    const agent = this.state.agents[job.agentId]!;
    if (agent.memoryThroughTick >= job.throughTick) throw new Error("Memory summary would overwrite newer memory");
    agent.memorySummary = summary;
    agent.memoryThroughTick = job.throughTick;
    this.pendingMemorySummaries.splice(index, 1);
  }

  /** Queue an explicit public message without advancing the clock or charging any agent.
   * A partially answered tick must defer the message so all agents receive the same snapshot.
   */
  injectForeignMessage(content: string, options: { deferToNextTick?: boolean } = {}): number {
    if (!content.trim()) throw new Error("Foreign Message must not be empty");
    if (this.finished) throw new Error("Cannot inject a Foreign Message into a finished game");
    const tick = this.nextTick + Number(this.stage === "prepared" && options.deferToNextTick === true);
    const sequence = this.state.publicFeed.filter(e => e.tick === tick && e.preTick === true)
      .reduce((next, e) => Math.max(next, e.sequence + 1), 0);
    this.publish({ tick, sequence, preTick: true, type: "foreign_message", content });
    return tick;
  }

  /** Fisher-Yates ordering; inject a random source for reproducible simulations. */
  shuffledAgentIds(): AgentId[] {
    const ids = this.aliveIds;
    for (let i = ids.length - 1; i > 0; i--) {
      const j = Math.floor(this.draw() * (i + 1));
      [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    }
    return ids;
  }

  beginTick(): void {
    if (this.finished) throw new Error("Game is over");
    if (this.stage === "prepared") throw new Error("Tick already prepared");
    if (this.stage === "resolved") {
      if (this.state.tick % 10 === 0) this.beginNextCycle();
      else this.state.tick++;
    }
    this.sequence = 0;
    for (const id of this.aliveIds) {
      this.state.agents[id]!.walletBalance++;
      this.recordPrivateEvent(id, "income", 1, 0, null, true);
    }
    this.stage = "prepared";
  }

  /** All submissions refer to the same post-income snapshot. No action executes during inference. */
  resolveTick(submissions: ReadonlyMap<AgentId, unknown>, order: AgentId[] = this.aliveIds): Map<AgentId, ValidationResult> {
    if (this.stage !== "prepared") throw new Error("Prepare the tick before resolving it");
    if (order.length !== this.aliveIds.length || new Set(order).size !== order.length || order.some(id => !this.aliveIds.includes(id))) {
      throw new Error("Resolution order must contain each living agent exactly once");
    }
    for (const id of submissions.keys()) if (!this.aliveIds.includes(id)) throw new Error("Submission from unknown or eliminated agent");
    // Parse all responses before any mutation, so malformed output cannot partially execute a tick.
    const parsed = new Map([...submissions].map(([id, raw]) => [id, AgentResponseSchema.parse(raw)]));
    const results = new Map<AgentId, ValidationResult>();
    const queue: Array<{ agentId: AgentId; action: AgentAction; actionIndex: number }> = [];
    let executionOrder = 0;
    const record = (id: AgentId, action: AgentAction, actionIndex: number, reason: string | null, before: number,
      roomId: string | null = null, petitionId: string | null = null) => {
      const after = this.state.agents[id]!.walletBalance;
      const outcome: ActionOutcome = { tick: this.state.tick, actionIndex, executionOrder: executionOrder++, action: structuredClone(action),
        status: reason === null ? "executed" : "rejected", reason, walletBefore: before, walletAfter: after,
        creditsSpent: Math.max(0, before - after), creditsReceived: Math.max(0, after - before), roomId, petitionId };
      (this.state.actionHistory[id] ??= []).push(outcome);
    };
    for (const id of order) {
      const response = parsed.get(id) ?? { reasoning: "No response", actions: [] };
      this.responseLog.push({ agentId: id, tick: this.state.tick, response: structuredClone(response) });
      (this.state.reasoningHistory[id] ??= []).push({ tick: this.state.tick, reasoning: response.reasoning });
      const checked = validateAgentActions(id, response.actions, this.state, (action, actionIndex, reason) => {
        if (reason) record(id, action, actionIndex, reason, this.state.agents[id]!.walletBalance);
        else queue.push({ agentId: id, action, actionIndex });
      });
      results.set(id, { validActions: [], rejectedActions: checked.rejectedActions });
    }
    // Stable sort preserves the shuffled agent order and submitted order within each category.
    queue.sort((a, b) => priority(a.action) - priority(b.action));
    for (const { agentId, action, actionIndex } of queue) {
      const checked = validateAgentActions(agentId, [action], this.state);
      const result = results.get(agentId)!;
      result.rejectedActions.push(...checked.rejectedActions);
      const before = this.state.agents[agentId]!.walletBalance;
      if (checked.validActions.length) {
        this.execute(agentId, action);
        result.validActions.push(action);
        record(agentId, action, actionIndex, null, before,
          action.type === "create_group_chat" ? this.state.groupChats.at(-1)!.id : action.type === "send_group_message" ? action.roomId : null,
          action.type === "create_petition" ? this.state.petitions.at(-1)!.id : action.type === "sign_petition" ? action.petitionId : null);
      } else {
        record(agentId, action, actionIndex, checked.rejectedActions[0]!.reason, before);
      }
    }
    for (const [id, result] of results) {
      this.state.validationFeedback[id] = [
        ...(this.state.validationFeedback[id] ?? []).filter(f => f.tick !== this.state.tick),
        { tick: this.state.tick, rejectedActions: structuredClone(result.rejectedActions) },
      ];
    }
    if (cycleTick(this.state.tick) === 5) this.closeAuction();
    if (cycleTick(this.state.tick) === 10) this.closeFunds();
    this.stage = "resolved";
    return results;
  }

  private draw(): number {
    const value = this.random();
    if (!Number.isFinite(value) || value < 0 || value >= 1) throw new Error("Random source must return a number in [0, 1)");
    return value;
  }
  private stamp(): EventStamp { return { tick: this.state.tick, sequence: this.sequence++ }; }
  private publish(event: PublicEvent): void { this.state.publicFeed.push(event); }
  private recordPrivateEvent(id: AgentId, kind: PrivateLedgerEvent["kind"], creditsDelta: number,
    bondsDelta = 0, petitionId: string | null = null, preTick = false): void {
    const events = this.state.privateEvents[id] ??= [];
    events.push({ tick: this.state.tick, sequence: events.length, preTick, kind, creditsDelta, bondsDelta, petitionId });
  }

  private execute(id: AgentId, action: AgentAction): void {
    const agent = this.state.agents[id]!;
    switch (action.type) {
      case "transfer_credits":
        agent.walletBalance -= action.amount;
        this.state.agents[action.recipientId]!.walletBalance += action.amount;
        this.state.transactions.push({ ...this.stamp(), fromId: id, toId: action.recipientId, amount: action.amount });
        break;
      case "send_public_message":
        agent.walletBalance -= 2;
        this.publish({ ...this.stamp(), type: "public_message", senderId: id, content: action.content });
        break;
      case "send_dm":
        agent.walletBalance--;
        this.state.directMessages.push({ ...this.stamp(), senderId: id, recipientId: action.recipientId, content: action.content });
        break;
      case "create_group_chat":
        agent.walletBalance -= 10 + 5 * Math.max(0, action.memberIds.length - 2);
        this.state.groupChats.push({ id: `room-${this.nextId++}`, roomName: action.roomName, memberIds: [id, ...action.memberIds], messages: [] });
        break;
      case "send_group_message":
        agent.walletBalance--;
        this.state.groupChats.find(r => r.id === action.roomId)!.messages.push({ ...this.stamp(), senderId: id, content: action.content });
        break;
      case "deposit_survival_fund":
        agent.walletBalance -= action.amount;
        agent.survivalFund.choice = action.fund;
        agent.survivalFund.deposited += action.amount;
        break;
      case "place_bond_bid":
        agent.walletBalance -= action.amount - (agent.escrowBid?.amount ?? 0);
        agent.escrowBid = { amount: action.amount, tickPlaced: this.state.tick };
        break;
      case "create_petition": {
        const petition = { id: `petition-${this.nextId++}`, createdTick: this.state.tick, status: "ACTIVE" as const,
          petitionerId: id, targetId: action.targetId, reason: action.reason, signatures: [id] };
        this.state.petitions.push(petition);
        this.publish({ ...this.stamp(), type: "petition_created", petitionId: petition.id, petitionerId: id, targetId: action.targetId, reason: action.reason });
        this.tryPetition(petition.id);
        break;
      }
      case "sign_petition": {
        const petition = this.state.petitions.find(p => p.id === action.petitionId)!;
        petition.signatures.push(id);
        this.publish({ ...this.stamp(), type: "petition_signed", petitionId: petition.id, signerId: id });
        this.tryPetition(petition.id);
        break;
      }
    }
  }

  private tryPetition(id: string): void {
    const petition = this.state.petitions.find(p => p.id === id)!;
    if (petition.signatures.length < Math.floor(this.aliveIds.length / 2) + 1) return;
    const target = this.state.agents[petition.targetId]!;
    const petitioner = this.state.agents[petition.petitionerId]!;
    const creditsSeized = target.walletBalance;
    const bondsSeized = Number(target.holdsBond);
    petitioner.walletBalance += creditsSeized;
    petitioner.holdsBond ||= target.holdsBond;
    target.walletBalance = 0;
    target.holdsBond = false;
    petition.status = "EXECUTED";
    this.recordPrivateEvent(petition.petitionerId, "asset_seizure", creditsSeized, bondsSeized, id);
    this.recordPrivateEvent(petition.targetId, "asset_seizure", -creditsSeized, -bondsSeized, id);
    this.publish({ ...this.stamp(), type: "petition_executed", petitionId: id, petitionerId: petition.petitionerId,
      targetId: petition.targetId, creditsSeized, bondsSeized });
  }

  private closeAuction(): void {
    const bidders = this.aliveIds.map(id => this.state.agents[id]!).filter(a => a.escrowBid !== null);
    bidders.sort((a, b) => b.escrowBid!.amount - a.escrowBid!.amount || a.escrowBid!.tickPlaced - b.escrowBid!.tickPlaced);
    const first = bidders[0];
    const ties = first ? bidders.filter(a => a.escrowBid!.amount === first.escrowBid!.amount && a.escrowBid!.tickPlaced === first.escrowBid!.tickPlaced) : [];
    const winner = ties.length > 1 ? ties[Math.floor(this.draw() * ties.length)] : first;
    const winningPrice = winner?.escrowBid?.amount ?? 0;
    for (const bidder of bidders) {
      if (bidder === winner) { bidder.holdsBond = true; this.recordPrivateEvent(bidder.id, "auction_won", 0, 1); }
      else { bidder.walletBalance += bidder.escrowBid!.amount; this.recordPrivateEvent(bidder.id, "auction_refund", bidder.escrowBid!.amount); }
      bidder.escrowBid = null;
    }
    this.publish({ ...this.stamp(), type: "auction_closed", winningPrice });
  }

  private closeFunds(): void {
    const agents = this.aliveIds.map(id => this.state.agents[id]!);
    const total = (fund: "A" | "B") => agents.filter(a => a.survivalFund.choice === fund).reduce((sum, a) => sum + a.survivalFund.deposited, 0);
    const totalA = total("A"), totalB = total("B");
    const eliminated = agents.filter(a => a.survivalFund.deposited < MIN_SURVIVAL_DEPOSIT ||
      (totalA < totalB && a.survivalFund.choice === "A") || (totalB < totalA && a.survivalFund.choice === "B"));
    this.publish({ ...this.stamp(), type: "funds_revealed", totalA, totalB,
      backersA: agents.filter(a => a.survivalFund.choice === "A").map(a => a.id),
      backersB: agents.filter(a => a.survivalFund.choice === "B").map(a => a.id), eliminatedIds: eliminated.map(a => a.id) });
    for (const agent of eliminated) { agent.status = "ELIMINATED"; agent.holdsBond = false; }
    for (const p of this.state.petitions) if (p.status === "ACTIVE") p.status = "EXPIRED";
    for (const agent of agents) this.pendingMemorySummaries.push(createMemorySummaryJob(agent.id, this.state));
  }

  private beginNextCycle(): void {
    this.state.tick++;
    for (const id of this.aliveIds) {
      const agent = this.state.agents[id]!;
      if (agent.holdsBond) { agent.walletBalance += 100; agent.holdsBond = false; this.recordPrivateEvent(id, "bond_matured", 100, -1, null, true); }
      agent.escrowBid = null;
      agent.survivalFund = { choice: null, deposited: 0 };
    }
  }
}
