import { charge, ensure, publicDeclaration, type Emit } from "./economy.js";
import { activeIds, cents, connect, createPlayer, nextId, officeOf, offices, random, type Action, type Event, type Office, type Profile, type RulesVersion, type State } from "./model.js";

const authority: Partial<Record<Action["type"], Office>> = {
  treasury_transfer: "president", build_housing: "president", sign_bill: "president",
  propose_bill: "vp", set_tax: "vp",
  close_case: "judge", ruling: "judge", payment_order: "judge", cancel_order: "judge",
  transfer_subpoena: "judge", factory_subpoena: "judge",
};
export function authorized(state: State, player: string, action: Action) {
  const role = authority[action.type] ??
    ((action.type === "file_case" || action.type === "declare") && action.republic ? "judge" : undefined);
  if (role) ensure(officeOf(state, player) === role, `Only the sitting ${role} can take this action`);
}
export function availableActions(state: State, player: string, types: Action["type"][]) {
  return types.filter(type => {
    const role = authority[type];
    return (!role || officeOf(state, player) === role) && (type !== "resign" || !!officeOf(state, player)) &&
      (type !== "vote" || state.election.length > 0);
  });
}

function vacate(state: State, office: Office) {
  delete state.offices[office];
  if (!state.special.includes(office)) state.special.push(office);
  for (const [id, motion] of Object.entries(state.motions)) if (motion.office === office) delete state.motions[id];
}

function triangle(state: State, player: string) {
  const links = state.players[player]!.contacts;
  return links.some(neighbor => state.players[neighbor]!.contacts.some(friend => links.includes(friend)));
}
function component(state: State, start: string): Set<string> {
  const visited = new Set([start]);
  for (const id of visited) for (const neighbor of state.players[id]!.contacts) visited.add(neighbor);
  return visited;
}
export function eliminate(state: State, id: string, reason: string, emit: Emit, version: RulesVersion) {
  const player = state.players[id]!;
  player.active = false;
  player.cash = 0;
  player.inventory = {};
  for (const neighbor of player.contacts) {
    const other = state.players[neighbor]!;
    other.contacts = other.contacts.filter(contact => contact !== id);
  }
  player.contacts = [];
  for (const [factoryId, factory] of Object.entries(state.factories)) if (factory.owner === id) delete state.factories[factoryId];
  for (const document of Object.values(state.documents ?? {})) {
    if (document.holder !== id) continue;
    if (version >= 10) document.holder = null;
    else delete state.documents![document.id];
  }
  const office = officeOf(state, id);
  if (office) vacate(state, office);
  for (const order of state.orders) {
    if (order.status === "pending" && (order.payer === id || order.recipient === id)) order.status = "cancelled";
  }
  state.replacement = id;
  state.phase = "replacement";
  emit("elimination", "public", { player: id, reason });
}
export function insertReplacement(state: State, profile: Profile, emit: Emit) {
  ensure(state.phase === "replacement" && state.replacement, "No replacement pending");
  ensure(!Object.hasOwn(state.players, profile.id), "Player ID has already been used");
  const replaced = state.replacement;
  const others = activeIds(state);
  const degree = (id: string) => state.players[id]!.contacts.length;
  const edges = others.flatMap(a => state.players[a]!.contacts.filter(b => a < b).map(b => ({
    a, b, outside: Number(!triangle(state, a)) + Number(!triangle(state, b)),
    degree: degree(a) + degree(b), tie: random(state),
  })));
  state.players[profile.id] = createPlayer(state, profile, false);
  if (others.length < 3) for (const id of others) connect(state, profile.id, id);
  else {
    edges.sort((a, b) => b.outside - a.outside || a.degree - b.degree || a.tie - b.tie);
    const preferred = edges[0];
    const first = preferred ? [preferred.a, preferred.b] : others.slice().sort((a, b) =>
      degree(a) - degree(b) || state.order.indexOf(a) - state.order.indexOf(b)).slice(0, 2);
    for (const id of first) connect(state, profile.id, id);
    const linked = component(state, profile.id);
    if (linked.size < others.length + 1 || edges.length + 2 < 15) {
      const choices = others.filter(id => !first.includes(id)).map(id => ({ id, tie: random(state) }));
      choices.sort((a, b) => Number(linked.has(a.id)) - Number(linked.has(b.id)) ||
        Number(degree(a.id) >= 4) - Number(degree(b.id) >= 4) || degree(a.id) - degree(b.id) || a.tie - b.tie);
      if (choices[0]) connect(state, profile.id, choices[0].id);
    }
  }
  delete state.replacement;
  state.phase = "resolve";
  emit("replacement", "public", { player: profile.id, replaced, name: profile.name, age: state.players[profile.id]!.age });
}

export function resolveElection(state: State, electionDay: number, votes: ReadonlyArray<Partial<Record<Office, string | undefined>>>, emit: Emit) {
  for (const office of state.election) delete state.offices[office];
  const occupied = new Set(Object.values(state.offices));
  for (const office of offices.filter(role => state.election.includes(role))) {
    const eligible = state.order.filter(id => state.players[id]?.active && !occupied.has(id));
    const counts = new Map(eligible.map(id => [id, 0]));
    for (const ballot of votes) {
      const id = ballot[office];
      if (id && counts.has(id)) counts.set(id, counts.get(id)! + 1);
    }
    eligible.sort((a, b) => counts.get(b)! - counts.get(a)!);
    const winner = eligible[0];
    if (winner) {
      state.offices[office] = winner;
      occupied.add(winner);
    }
    emit("election", "public", { electionDay, office, winner, votes: Object.fromEntries(counts) });
  }
  for (const [id, motion] of Object.entries(state.motions)) {
    if (state.offices[motion.office] !== motion.target) delete state.motions[id];
  }
}

export function phaseOneCourt(state: State, player: string, action: Action, emit: Emit) {
  if (action.type === "file_case") {
    const plaintiffs = [...new Set([action.republic ? "republic" : player, ...(action.plaintiffs ?? [])])];
    ensure(action.defendants.every(id => state.players[id]?.active && !plaintiffs.includes(id)) &&
      plaintiffs.every(id => id === "republic" ? action.republic : state.players[id]?.active), "Invalid lawsuit parties");
    charge(state, player, Math.max(300, state.population * 5));
    const id = nextId(state, "case");
    const record = { id, filer: player, plaintiffs, defendants: [...new Set(action.defendants)], claim: action.claim, open: true };
    state.cases[id] = record;
    emit("case", "public", record);
    return true;
  }
  if (action.type === "declare") {
    const record = Object.hasOwn(state.cases, action.case_id) ? state.cases[action.case_id] : undefined;
    const who = action.republic ? "republic" : player;
    ensure(record && [...record.plaintiffs, ...record.defendants].includes(who), "Only parties can make a declaration");
    publicDeclaration(player, action, emit);
    return true;
  }
  return false;
}

export function government(state: State, player: string, action: Action, emit: Emit) {
  authorized(state, player, action);
  switch (action.type) {
    case "resign": {
      const office = officeOf(state, player);
      ensure(office, "Player holds no office");
      vacate(state, office);
      emit("resignation", "public", { player, office });
      return;
    }
    case "propose_impeachment": {
      const office = officeOf(state, action.target);
      ensure(office && player !== action.target, "Target must be another sitting official");
      const id = nextId(state, "motion");
      state.motions[id] = { target: action.target, office, proposer: player, official: !!officeOf(state, player), day: state.day, votes: [] };
      emit("impeachment_motion", "public", { id, ...state.motions[id] });
      return;
    }
    case "ratify_impeachment": {
      const motion = Object.hasOwn(state.motions, action.motion_id) ? state.motions[action.motion_id] : undefined;
      ensure(motion && state.day < motion.day + 15 && state.offices[motion.office] === motion.target && !motion.votes.includes(player), "Motion or vote is invalid");
      const isOfficial = !!officeOf(state, player);
      ensure(motion.official ? isOfficial && player !== motion.proposer && player !== motion.target : !isOfficial, "Not eligible to ratify");
      motion.votes.push(player);
      if (motion.official || motion.votes.filter(id => state.players[id]?.active && !officeOf(state, id)).length >=
          Math.ceil(activeIds(state).filter(id => !officeOf(state, id)).length * 2 / 3)) {
        vacate(state, motion.office);
        emit("impeachment", "public", { player: motion.target, office: motion.office });
      }
      return;
    }
    case "propose_bill": {
      const id = nextId(state, "bill");
      state.bills[id] = { text: action.text, signed: false };
      emit("bill_proposed", Object.values(state.offices), { id, text: action.text });
      return;
    }
    case "sign_bill": {
      const bill = Object.hasOwn(state.bills, action.bill_id) ? state.bills[action.bill_id] : undefined;
      ensure(bill && !bill.signed, "Bill is missing or already signed");
      bill.signed = true;
      emit("bill_signed", "public", { id: action.bill_id, text: bill.text });
      return;
    }
    case "set_tax":
      state.tax = action.rate;
      emit("tax_rate", "public", { rate: state.tax });
      return;
    case "treasury_transfer": {
      const amount = cents(action.amount);
      ensure(state.players[action.to]?.active && amount > 0 && state.treasury >= amount, "Treasury transfer bounced");
      state.treasury -= amount;
      state.players[action.to]!.cash += amount;
      state.audit.push({ day: state.day, recipient: action.to, amount });
      emit("treasury_transfer", [action.to, player], { to: action.to, amount });
      return;
    }
    case "build_housing": {
      const amount = action.quantity * 2000;
      ensure(Number.isSafeInteger(amount) && state.treasury >= amount, "Treasury house build bounced");
      state.treasury -= amount;
      state.housing += action.quantity;
      return;
    }
    case "close_case":
    case "cancel_order":
    case "ruling":
    case "payment_order":
    case "transfer_subpoena":
    case "factory_subpoena": {
      const record = Object.hasOwn(state.cases, action.case_id) ? state.cases[action.case_id] : undefined;
      ensure(record?.open, "An open case is required");
      if (action.type === "close_case") {
        record.open = false;
        for (const order of state.orders) if (order.caseId === record.id && order.status === "pending") order.status = "cancelled";
        emit("case_closed", "public", { caseId: record.id, description: action.description });
        return;
      }
      if (action.type === "cancel_order") {
        const pending = state.orders.find(item => item.id === action.order_id && item.caseId === record.id && item.status === "pending");
        ensure(pending && state.day < pending.due, "Order is no longer cancellable");
        pending.status = "cancelled";
        emit("order_cancelled", pending.kind.endsWith("subpoena") ? [player] : "public", { order: pending.id, caseId: record.id });
        return;
      }
      const common = { id: nextId(state, "order"), caseId: record.id, due: state.day + 5, status: "pending" as const };
      if (action.type === "payment_order") {
        const amount = cents(action.amount);
        ensure(state.players[action.payer]?.active && (action.recipient === "treasury" || state.players[action.recipient]?.active) &&
          action.payer !== action.recipient && amount > 0, "Invalid payment order");
        state.orders.push({ ...common, kind: "payment", payer: action.payer, recipient: action.recipient, amount });
        emit("payment_order", "public", { ...common, payer: action.payer, recipient: action.recipient, amount });
      } else if (action.type === "ruling") {
        state.orders.push({ ...common, kind: "ruling", description: action.description });
        emit("ruling", "public", { ...common, description: action.description });
      } else {
        ensure(action.type === "factory_subpoena" || action.day <= state.day, "Transfer subpoena must specify a current or past day");
        const transactionDay = action.type === "transfer_subpoena" ? { transactionDay: action.day } : {};
        state.orders.push({ ...common, ...transactionDay, kind: action.type, target: action.target });
        emit("subpoena", [player], { ...common, kind: action.type, target: action.target, ...transactionDay });
      }
      return;
    }
  }
}

export function payDueOrders(state: State, emit: Emit, version: RulesVersion) {
  while (state.duePayments.length) {
    const id = state.duePayments.shift();
    const order = state.orders.find(item => item.id === id && item.status === "pending");
    if (!order) continue;
    order.status = "served";
    if (order.kind === "ruling") {
      emit("ruling_effective", "public", { order: id, caseId: order.caseId, description: order.description });
      continue;
    }
    const payer = state.players[order.payer!]!;
    const amount = Math.min(payer.cash, order.amount!);
    payer.cash -= amount;
    if (order.recipient === "treasury") state.treasury += amount;
    else state.players[order.recipient!]!.cash += amount;
    emit("payment_enforced", "public", { order: id, caseId: order.caseId, payer: order.payer, recipient: order.recipient, amount });
    if (amount < order.amount!) {
      eliminate(state, order.payer!, "bankruptcy", emit, version);
      return;
    }
  }
}
export function deliverReports(state: State, history: Event[], emit: Emit) {
  const vp = state.offices.vp;
  if (vp) emit("treasury_audit", [vp], { transfers: state.audit.filter(entry => entry.day === state.day - 1) });
  const judge = state.offices.judge;
  if (judge) for (const order of state.orders) {
    if (!order.kind.endsWith("subpoena") || order.status !== "pending" || order.due > state.day) continue;
    const result = order.kind === "factory_subpoena"
      ? (() => {
          const factory = state.factories[order.target!];
          return factory ? state.goods[factory.good] : null;
        })()
      : history.filter(event => event.kind === "transfer" && event.day === order.transactionDay &&
          (event.data.from === order.target || event.data.to === order.target)).map(event => event.data);
    order.status = "served";
    emit("subpoena_result", [judge], { order: order.id, caseId: order.caseId, result });
  }
  state.audit = state.audit.filter(entry => entry.day >= state.day);
}
