import { createHash, createHmac } from "node:crypto";
import { cents, citizenSaleWeight, connect, maxCitizenSales, maxFactoryWorkers, nextId, officeOf, populationRules,
  type Action, type Event, type Good, type RulesVersion, type SavedAction, type State } from "./model.js";

export type Emit = (kind: string, audience: Event["audience"], data: Event["data"], visibleDay?: number) => void;
export function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
export function charge(state: State, player: string, amount: number) {
  const owner = state.players[player]!;
  ensure(Number.isSafeInteger(amount) && amount >= 0 && owner.cash >= amount, "Insufficient cash or invalid amount");
  owner.cash -= amount;
}
export function stock(state: State, player: string, good: string, delta: number) {
  const inventory = state.players[player]!.inventory;
  const balance = (inventory[good] ?? 0) + delta;
  ensure(Number.isSafeInteger(balance) && balance >= 0, "Insufficient goods or invalid quantity");
  if (balance) inventory[good] = balance;
  else delete inventory[good];
}
export function cashSupply(state: State) {
  return Object.values(state.players).reduce((total, player) => total + player.cash, 0);
}
function broadcastFee(state: State) {
  return Math.max(300, Math.round(cashSupply(state) * 0.005));
}
export const dmCharacterLimit = 500;
export const broadcastCharacterLimit = 1000;

export function truncateMessage(text: string, limit: number) {
  const chars = Array.from(text);
  return { original: chars.length, sent: chars.length <= limit ? text : chars.slice(0, limit - 5).join("") + "[...]" };
}
function shorten(text: string, limit: number, player: string, emit: Emit) {
  const { original, sent } = truncateMessage(text, limit);
  if (original > limit) emit("warning", [player], { reason: "Message truncated", original, limit, sent });
  return sent;
}

type Transfer = Extract<Action, { type: "transfer" }>;

function deferredTransfer(action: Transfer, version: RulesVersion) {
  return version >= 10 ? action.to !== "treasury" : action.queued === true;
}

function delivery(state: State, player: string, action: Transfer, emit: Emit, deferred: boolean, afterProduction = false) {
  const sender = state.players[player]!;
  const target = state.players[action.to];
  ensure(action.to === "treasury" || (target?.active && sender.contacts.includes(action.to)), "Recipient must be a living social contact");
  if (action.amount !== undefined) {
    ensure(!action.good && action.quantity === undefined && !action.queued, "Cash transfers cannot contain goods or queue");
    const amount = cents(action.amount);
    ensure(amount > 0, "Transfer must be at least one cent");
    if (deferred && !afterProduction) return false;
    charge(state, player, amount);
    if (action.to === "treasury") state.treasury += amount;
    else target!.cash += amount;
    emit("transfer", [player, action.to], { from: player, to: action.to, amount });
    return true;
  }
  ensure(target && action.good && state.goods[action.good] && action.quantity !== undefined, "A goods transfer requires a good and quantity");
  if (deferred && !afterProduction) return false;
  const quantity = deferred ? Math.min(sender.inventory[action.good] ?? 0, action.quantity) : action.quantity;
  if (quantity) {
    stock(state, player, action.good, -quantity);
    stock(state, action.to, action.good, quantity);
    emit("transfer", [player, action.to], { from: player, to: action.to, good: action.good, quantity });
  }
  if (quantity < action.quantity) emit("warning", [player], { reason: "Partial transfer", requested: action.quantity, quantity });
  return true;
}

export function earlyAction(state: State, player: string, action: Action, key: string, emit: Emit, version: RulesVersion): boolean {
  const owner = state.players[player]!;
  switch (action.type) {
    case "dm":
      ensure(action.to !== player && state.players[action.to]?.active &&
        (owner.contacts.includes(action.to) || (officeOf(state, player) && officeOf(state, action.to))), "DM recipient is not eligible");
      emit("dm", [player, action.to], { from: player, to: action.to, text: shorten(action.text, dmCharacterLimit, player, emit) }, state.day + 1);
      return true;
    case "broadcast": {
      charge(state, player, broadcastFee(state));
      emit("broadcast", "public", { player, text: shorten(action.text, broadcastCharacterLimit, player, emit) });
      return true;
    }
    case "create_document": {
      charge(state, player, Math.round(broadcastFee(state) / 2));
      const id = nextId(state, "document");
      (state.documents ??= {})[id] = { id, creator: player, createdDay: state.day, text: action.text, holder: player };
      emit("document_created", [player], { documentId: id });
      return true;
    }
    case "transfer_document": {
      ensure(state.players[action.to]?.active && owner.contacts.includes(action.to), "Recipient must be a living social contact");
      const document = state.documents?.[action.document_id];
      ensure(document?.holder === player, "You must hold the document to transfer it");
      document.holder = action.to;
      emit("document_transfer", [player, action.to], { documentId: document.id, from: player, to: action.to });
      return true;
    }
    case "introduce": {
      const a = state.players[action.first];
      const b = state.players[action.second];
      ensure(a?.active && b?.active && action.first !== action.second && owner.contacts.includes(action.first) &&
        owner.contacts.includes(action.second) && !a.contacts.includes(action.second) &&
        a.contacts.length < 5 && b.contacts.length < 5, "Invalid introduction");
      charge(state, player, Math.round(cashSupply(state) * 0.02));
      connect(state, action.first, action.second);
      emit("introduction", "public", { player, first: action.first, second: action.second });
      return true;
    }
    case "transfer":
      return delivery(state, player, action, emit, deferredTransfer(action, version));
    case "display": {
      const good = state.goods[action.good];
      ensure(good && (owner.inventory[good.id] ?? 0) >= action.quantity, "Display goods unavailable");
      if (version >= 4) {
        if (version < 6) ensure(good.order > 1, "Order-1 goods cannot be displayed");
        ensure(!owner.displayedGoods?.includes(good.id), "You have already displayed this good");
      }
      if (version >= 6) {
        const used = owner.displayedGoods?.filter(id => state.goods[id]?.order === good.order).length ?? 0;
        ensure(used < good.order, `Lifetime display limit reached for order ${good.order}`);
      }
      const score = good.order * action.quantity;
      charge(state, player, 100 * score);
      stock(state, player, good.id, -action.quantity);
      owner.status += score;
      if (version >= 4) (owner.displayedGoods ??= []).push(good.id);
      emit("display", "public", { player, good: good.id, name: good.name, quantity: action.quantity, score });
      return true;
    }
    case "recover":
      ensure(owner.illSince !== undefined && state.day <= owner.illSince + 5, "No curable illness");
      charge(state, player, Math.round((owner.age / 900) * (cashSupply(state) + state.treasury)));
      delete owner.illSince;
      emit("recovery", [player], { player });
      return true;
    case "build_factory": {
      const good = "name" in action
        ? recipe(state, player, action.name, action.inputs, key, "Factory construction requires both distinct input goods")
        : state.goods[action.good];
      if ("name" in action) {
        ensure(good && Number.isSafeInteger((owner.inventory[good.id] ?? 0) + 1), "Invalid output quantity");
      } else {
        ensure(good && (owner.inventory[good.id] ?? 0) > 0, "A finished output unit is required");
      }
      const count = Object.values(state.factories).filter(factory => factory.owner === player).length;
      const basePrice = version >= 7 ? 300 : 300 * good.order;
      charge(state, player, basePrice * 4 ** count);
      if ("name" in action) {
        if (version >= 9) {
          registerGood(state, good, emit);
          for (const input of good.inputs) stock(state, player, input, -1);
          (state.newFactoryUnits ??= []).push({ player, good: good.id });
        } else produceOne(state, player, good, emit);
      } else stock(state, player, good.id, -1);
      const id = nextId(state, "factory");
      state.factories[id] = { id, owner: player, good: good.id, created: state.serial };
      emit("factory_built", [player], { factory: id, good: good.id });
      return true;
    }
    case "demolish_factory": {
      const id = action.factory_id;
      ensure(Object.hasOwn(state.factories, id) && state.factories[id]?.owner === player, "Demolition must target your own factory");
      delete state.factories[id];
      state.accepted = state.accepted.filter(({ player: queuedPlayer, action: queued, index }) => {
        if ((queued.type === "labor_bid" || queued.type === "manual_production") &&
          "factory_id" in queued && queued.factory_id === id) {
          emit("warning", [queuedPlayer], { index, action: queued.type, factory: id, reason: "Production canceled because the factory was demolished" });
          return false;
        }
        return true;
      });
      emit("factory_demolished", [player], { factory: id });
      return true;
    }
    default: return false;
  }
}

export function publicDeclaration(player: string, action: Extract<Action, { type: "declare" }>, emit: Emit) {
  emit("declaration", "public", { player: action.republic ? "republic" : player, caseId: action.case_id,
    text: shorten(action.text, 1500, player, emit) });
}

function recipe(state: State, player: string, name: string, submittedInputs: string[] | undefined, key: string, missing: string): Good {
  const inputs = (submittedInputs ?? []).slice().sort();
  const materials = inputs.map(id => state.goods[id]);
  ensure(inputs.length === 0 || (inputs[0] !== inputs[1] && materials.every(good => good &&
    (state.players[player]!.inventory[good.id] ?? 0) > 0)), missing);
  const id = inputs.length
    ? createHmac("sha256", key).update("recipe:" + inputs.join("+")).digest("hex")
    : createHash("sha256").update("base:" + name.normalize("NFC").toLowerCase()).digest("hex");
  const good = state.goods[id] ?? {
    id, name, order: inputs.length ? materials.reduce((total, good) => total + good!.order, 0) : 1,
    tier: inputs.length ? 1 + Math.max(...materials.map(good => good!.tier)) : 1, inputs,
  };
  ensure(Number.isSafeInteger(good.order), "Recipe exceeds supported order");
  return good;
}

function registerGood(state: State, good: Good, emit: Emit) {
  if (!state.goods[good.id]) {
    state.goods[good.id] = good;
    emit("discovery", "public", { good: good.id, name: good.name, order: good.order, tier: good.tier });
  }
}

function creditProducedUnit(state: State, player: string, good: string, emit: Emit) {
  stock(state, player, good, 1);
  emit("production", [player], { player, good, quantity: 1 });
}

function produceOne(state: State, player: string, good: Good, emit: Emit) {
  registerGood(state, good, emit);
  for (const input of good.inputs) stock(state, player, input, -1);
  creditProducedUnit(state, player, good.id, emit);
}

function manual(state: State, player: string, action: Extract<Action, { type: "manual_production" }>, key: string, emit: Emit) {
  if ("name" in action) {
    produceOne(state, player, recipe(state, player, action.name, action.inputs, key,
      "Manual production requires both distinct input goods"), emit);
    return;
  }
  const factory = state.factories[action.factory_id];
  ensure(factory?.owner === player, "Manual production must target your own factory");
  const good = state.goods[factory.good]!;
  const inventory = state.players[player]!.inventory;
  ensure(good.inputs.every(id => (inventory[id] ?? 0) > 0), "Manual factory run requires both recipe inputs");
  ensure(Number.isSafeInteger((inventory[good.id] ?? 0) + 1), "Invalid output quantity");
  produceOne(state, player, good, emit);
}

function sellToCitizens(state: State, actions: SavedAction[], emit: Emit, version: RulesVersion, budget: number,
  materialHolds?: Map<string, Map<string, number>>) {
  const weights = new Map<string, bigint>();
  const quantities = new Map<string, number>();
  const sales = [];
  for (const { player, action } of actions) {
    if (action.type !== "sell") continue;
    const good = state.goods[action.good];
    if (!good) continue;
    const available = (state.players[player]!.inventory[good.id] ?? 0) - (materialHolds?.get(player)?.get(good.id) ?? 0);
    const remaining = version >= 9 ? maxCitizenSales - (quantities.get(player) ?? 0) : Infinity;
    const quantity = Math.min(action.quantity, available, remaining);
    if (quantity <= 0) continue;
    stock(state, player, good.id, -quantity);
    quantities.set(player, (quantities.get(player) ?? 0) + quantity);
    weights.set(player, (weights.get(player) ?? 0n) + citizenSaleWeight(quantity, good.order, version));
    sales.push({ player, good: good.id, name: good.name, order: good.order, quantity });
  }
  const weight = [...weights.values()].reduce((a, b) => a + b, 0n);
  for (const [player, value] of weights) {
    const gross = Number(BigInt(budget) * value / weight);
    const tax = Math.round(gross * state.tax);
    state.players[player]!.cash += gross - tax;
    state.treasury += tax;
    emit("market_payout", [player], { player, gross, tax });
  }
  return { sales, rate: weight ? budget / Number(weight) / 100 : null };
}

export function resolveMarket(state: State, actions: SavedAction[], key: string, emit: Emit, version: RulesVersion) {
  const active = actions.filter(({ player }) => state.players[player]?.active);
  const bids = active.flatMap(({ player, action }) => action.type === "labor_bid" ? [{
    player, action, price: cents(action.max_bid), filled: 0,
  }] : []);
  const top = state.population > 0 ? Math.floor(Math.log2(state.population)) : 0;
  let labor = 0;
  let employable = 0;
  let hired = 0;
  const awarded: typeof bids = [];
  const materialHolds = new Map<string, Map<string, number>>();
  const reserveInputs = (bid: (typeof bids)[number], inputs: string[]) => {
    if (!inputs.length) return;
    const materials = materialHolds.get(bid.player) ?? new Map<string, number>();
    for (const id of inputs) materials.set(id, (materials.get(id) ?? 0) + bid.filled);
    materialHolds.set(bid.player, materials);
  };
  const award = (bid: (typeof bids)[number], wage: number) => {
    const cost = wage * bid.filled;
    charge(state, bid.player, cost);
    labor += cost;
    hired += bid.filled;
    awarded.push(bid);
    emit("labor_fill", [bid.player], { factory: bid.action.factory_id, quantity: bid.filled, wage });
  };
  const reportShortfall = (bid: (typeof bids)[number]) => {
    if (bid.filled < bid.action.quantity) {
      emit("labor_shortfall", [bid.player], { factory: bid.action.factory_id, requested: bid.action.quantity, filled: bid.filled });
    }
  };
  for (let tier = top; tier > 0; tier--) {
    const supply = Math.floor(state.population / 2 ** tier);
    const reserve = 10 * 2 ** tier;
    employable += supply;
    let left = supply;
    const fills = bids.filter(bid => bid.action.tier === tier).sort((a, b) => b.price - a.price);
    if (version >= 5) {
      for (const bid of fills) {
        if (bid.price < reserve) {
          emit("warning", [bid.player], { factory: bid.action.factory_id, reason: "Bid below reserve" });
        } else if (left > 0) {
          const player = state.players[bid.player]!;
          const inputs = state.goods[state.factories[bid.action.factory_id]!.good]!.inputs;
          const reserved = materialHolds.get(bid.player);
          const requested = version >= 7 ? Math.min(bid.action.quantity, maxFactoryWorkers) : bid.action.quantity;
          bid.filled = Math.min(left, requested, Math.floor(player.cash / bid.price),
            ...inputs.map(id => (player.inventory[id] ?? 0) - (reserved?.get(id) ?? 0)));
          if (bid.filled > 0) {
            left -= bid.filled;
            reserveInputs(bid, inputs);
            award(bid, bid.price);
          }
        }
        reportShortfall(bid);
      }
      continue;
    }
    let demand = 0;
    const holds = new Map<string, number>();
    const winners: typeof bids = [];
    const ignoredForMaterials = new Set<(typeof bids)[number]>();
    for (const bid of fills) {
      const player = state.players[bid.player]!;
      const balance = player.cash - (holds.get(bid.player) ?? 0);
      if (bid.price < reserve || bid.action.quantity * bid.price > balance) {
        emit("warning", [bid.player], { factory: bid.action.factory_id, reason: "Bid below reserve or unaffordable" });
        continue;
      }
      const inputs = version >= 4 ? state.goods[state.factories[bid.action.factory_id]!.good]!.inputs : [];
      const reserved = materialHolds.get(bid.player);
      if (inputs.some(id => (player.inventory[id] ?? 0) - (reserved?.get(id) ?? 0) < bid.action.quantity)) {
        ignoredForMaterials.add(bid);
        emit("warning", [bid.player], { factory: bid.action.factory_id, reason: "Labor bid ignored: insufficient unreserved recipe materials for the requested quantity" });
        continue;
      }
      demand += bid.action.quantity;
      bid.filled = Math.min(left, bid.action.quantity);
      left -= bid.filled;
      if (bid.filled > 0) {
        holds.set(bid.player, (holds.get(bid.player) ?? 0) + bid.filled * bid.price);
        winners.push(bid);
        reserveInputs(bid, inputs);
      }
    }
    const wage = demand > supply && winners.length ? winners.at(-1)!.price : reserve;
    for (const bid of winners) award(bid, wage);
    for (const bid of fills) if (!ignoredForMaterials.has(bid)) reportShortfall(bid);
  }
  for (const bid of bids) if (bid.action.tier > top) emit("warning", [bid.player], { factory: bid.action.factory_id, reason: "This tier has no workers" });
  const budget = state.population * 100 + labor;
  const unemployed = employable - hired;
  const settleMarket = () => {
    const { sales, rate } = sellToCitizens(state, active, emit, version, budget, version >= 9 ? materialHolds : undefined);
    emit("market", "public", { budget, labor, employable, hired, unemployed, sales, rate });
    return sales;
  };
  const earlySales = version >= 9 ? settleMarket() : undefined;
  for (const { player, good } of state.newFactoryUnits ?? []) {
    if (state.players[player]?.active) creditProducedUnit(state, player, good, emit);
  }
  delete state.newFactoryUnits;
  for (const bid of awarded) {
    const good = state.goods[state.factories[bid.action.factory_id]!.good]!;
    const quantity = version >= 4 ? bid.filled :
      Math.min(bid.filled, ...good.inputs.map(id => state.players[bid.player]!.inventory[id] ?? 0));
    for (const input of good.inputs) stock(state, bid.player, input, -quantity);
    if (quantity) stock(state, bid.player, good.id, quantity);
    emit("production", [bid.player], { player: bid.player, good: good.id, quantity });
  }
  for (const { player, action } of active) {
    if (action.type !== "manual_production") continue;
    try {
      manual(state, player, action, key, emit);
    } catch (error) {
      emit("action_error", [player], { action: action.type, reason: (error as Error).message });
    }
  }
  for (const { player, action } of active) {
    if (action.type !== "transfer" || !deferredTransfer(action, version)) continue;
    try {
      delivery(state, player, action, emit, true, true);
    } catch (error) {
      emit("action_error", [player], { action: action.type, reason: (error as Error).message });
    }
  }
  const sales = earlySales ?? settleMarket();
  const { minimum, decayStartDay } = populationRules[version];
  if (state.day >= decayStartDay) state.population = Math.max(minimum, state.population - Math.floor(unemployed / 10));
  if (version >= 8) {
    const weightedUnitsSold = sales.reduce((total, { quantity, order }) => total + BigInt(quantity) * BigInt(order), 0n);
    state.population += Number(weightedUnitsSold / 8n);
  } else if (version >= 6) {
    const unitsSold = sales.reduce((total, sale) => total + sale.quantity, 0);
    state.population += Math.round(unitsSold / 20);
  }
  state.population += 2 * state.housing;
  state.housing = 0;
}
