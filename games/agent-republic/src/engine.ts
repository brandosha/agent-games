import { actionInRulesVersion, actionSchemaFor, actionSchemas, activeIds, officeOf, offices, random, shuffle, submissionSchema,
  type Action, type ActionType, type Event, type RulesVersion, type SavedAction, type State } from "./model.js";
import { earlyAction, ensure, resolveMarket, type Emit } from "./economy.js";
import { authorized, deliverReports, eliminate, government, payDueOrders, phaseOneCourt, resolveElection } from "./government.js";

export type Submission = { player: string; raw: string | null };

export function parse(raw: string | null): unknown {
  if (raw === null) return undefined;
  try { return JSON.parse(raw) as unknown; }
  catch { return undefined; }
}

function actionLimit(state: State, player: string, action: Action): string | undefined {
  switch (action.type) {
    case "dm": return `dm:${action.to}`;
    case "labor_bid": return `labor_bid:${action.factory_id}`;
    case "treasury_transfer": return `treasury_transfer:${action.to}`;
    case "transfer_subpoena":
    case "factory_subpoena": return "subpoena";
    case "file_case":
    case "declare": return action.republic ? action.type : undefined;
    case "ratify_impeachment": return officeOf(state, player) ? action.type : `ratify:${action.motion_id}`;
    case "propose_impeachment": return officeOf(state, player) ? action.type : undefined;
    case "build_factory":
    case "demolish_factory":
    case "create_document":
    case "transfer_document":
    case "transfer":
    case "sell": return undefined;
    default: return action.type;
  }
}

function validateAction(state: State, player: string, value: unknown, version: RulesVersion): Action {
  ensure(value && typeof value === "object" && "type" in value && typeof value.type === "string" &&
    Object.hasOwn(actionSchemas, value.type), "Unknown or missing action type");
  if (value.type === "vote") ensure(state.election.length, "No election is scheduled today");
  const type = value.type as ActionType;
  ensure(actionInRulesVersion(type, version), "Action is unavailable in this rules version");
  const schema = actionSchemaFor(type, version, state.election);
  const result = schema.safeParse(value);
  ensure(result.success, result.error?.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ") ?? "Invalid action");
  const action = result.data;
  authorized(state, player, action);
  if (action.type === "vote") {
    ensure(Object.values(action.votes).every(id => id === undefined || state.order.includes(id)),
      "Votes must name players eligible to play this day");
  }
  if (action.type === "labor_bid") {
    const factory = state.factories[action.factory_id];
    ensure(factory?.owner === player && state.goods[factory.good]?.tier === action.tier, "Bid must target your factory at its own tier");
  }
  if (action.type === "manual_production" && "factory_id" in action) {
    ensure(Object.hasOwn(state.factories, action.factory_id) && state.factories[action.factory_id]?.owner === player,
      "Manual production must target your own factory");
  }
  if (action.type === "sell") ensure(Object.hasOwn(state.goods, action.good), "Unknown good");
  return action;
}

function collectActions(state: State, submissions: Submission[], key: string, emit: Emit, version: RulesVersion) {
  const payloads = new Map(submissions.map(value => [value.player, value.raw]));
  state.accepted = [];
  for (const player of state.order) {
    const raw = payloads.get(player);
    if (raw == null) {
      state.players[player]!.journal = "";
      emit("warning", [player], { reason: "No submission received" });
      continue;
    }
    const result = submissionSchema.safeParse(parse(raw));
    if (!result.success) {
      state.players[player]!.journal = "";
      emit("action_error", [player], { reason: "Invalid daily JSON. Expected an actions array and a journal string." });
      continue;
    }
    state.players[player]!.journal = result.data.journal;
    emit("journal", [player], { player, text: result.data.journal });
    const used = new Set<string>();
    let mode: "manual_production" | "labor_bid" | undefined;
    result.data.actions.forEach((value, index) => {
      let action: Action | undefined;
      try {
        action = validateAction(state, player, value, version);
        const limit = actionLimit(state, player, action);
        ensure(!limit || !used.has(limit), "Daily action allowance already used");
        if (version < 7 && (action.type === "manual_production" || action.type === "labor_bid")) {
          ensure(!mode || mode === action.type, "Manual production and factory bids cannot share a day");
          mode = action.type;
        }
        const settled = phaseOneCourt(state, player, action, emit) || earlyAction(state, player, action, key, emit, version);
        if (!settled) state.accepted.push({ player, index, action });
        if (limit) used.add(limit);
        emit("action_accepted", [player], { index, action, settled });
      } catch (error) {
        emit("action_error", [player], { index, action: action?.type, reason: (error as Error).message });
      }
    });
  }
}

const governmentGroups: ActionType[][] = [
  ["resign", "propose_impeachment", "ratify_impeachment"],
  ["propose_bill", "sign_bill", "set_tax"],
  ["treasury_transfer", "build_housing"],
  ["close_case", "cancel_order", "ruling", "payment_order", "transfer_subpoena", "factory_subpoena"],
];
function eligible(items: SavedAction[], group: ActionType[]) {
  const actions = items.filter(item => group.includes(item.action.type));
  if (group.includes("propose_bill")) return actions.sort((a, b) => group.indexOf(a.action.type) - group.indexOf(b.action.type));
  if (group.includes("close_case")) return actions.sort((a, b) => Number(b.action.type === "close_case") - Number(a.action.type === "close_case"));
  return actions;
}

function resolveGovernment(state: State, emit: Emit) {
  const treasury = state.treasury;
  for (const group of governmentGroups) {
    for (const { player, index, action } of eligible(state.accepted, group)) {
      if (!state.players[player]?.active) continue;
      try {
        government(state, player, action, emit);
        emit("action_resolved", [player], { index, action: action.type });
      } catch (error) {
        emit("action_error", [player], { index, action: action.type, reason: (error as Error).message });
      }
    }
  }
  emit("treasury_summary", "public", { houses: state.housing, outflow: treasury - state.treasury });
  state.duePayments = state.orders.filter(order =>
    order.status === "pending" && order.due <= state.day && (order.kind === "ruling" || order.kind === "payment")).map(order => order.id);
  state.resolveStep = "court";
}

function ageAndAdvance(state: State, history: Event[], emit: Emit, version: RulesVersion) {
  while (state.agingQueue.length) {
    const id = state.agingQueue.shift()!;
    const player = state.players[id]!;
    player.age++;
    if (player.illSince !== undefined) {
      if (state.day >= player.illSince + 5) {
        eliminate(state, id, "illness", emit, version);
        return;
      }
    } else if (random(state) < 0.1 * (player.age / 100) ** 4) {
      player.illSince = state.day;
      emit("illness", [id], { player: id, deadline: state.day + 5 });
    }
  }
  const electionDay = state.day;
  state.day++;
  if (state.election.length) {
    const ballots = state.accepted.flatMap(({ action }) => action.type === "vote" ? [action.votes] : []);
    resolveElection(state, electionDay, ballots, emit);
  }
  state.order = shuffle(state, activeIds(state));
  for (const [id, motion] of Object.entries(state.motions)) if (state.day >= motion.day + 15) delete state.motions[id];
  state.election = (state.day - 5) % 20 === 0 ? [...offices] : state.special.filter(office => !state.offices[office]);
  state.special = [];
  state.phase = "actions";
  state.accepted = [];
  deliverReports(state, history, emit);
}

export function advanceState(state: State, submissions: Submission[], history: Event[], key: string, emit: Emit, version: RulesVersion) {
  if (state.phase === "replacement") throw new Error(`Replacement required for ${state.replacement}`);
  if (state.phase === "actions") {
    collectActions(state, submissions, key, emit, version);
    state.phase = "resolve";
    state.resolveStep = "government";
  }
  if (state.resolveStep === "government") resolveGovernment(state, emit);
  if (state.resolveStep === "court") {
    payDueOrders(state, emit, version);
    if (state.replacement) return;
    state.resolveStep = "market";
  }
  if (state.resolveStep === "market") {
    resolveMarket(state, state.accepted, key, emit, version);
    state.agingQueue = state.order.filter(id => state.players[id]?.active);
    state.resolveStep = "aging";
  }
  if (state.resolveStep === "aging") ageAndAdvance(state, history, emit, version);
}
