import { readFileSync } from "node:fs";
import { z } from "zod";
import { actionSchemas, currentRulesVersion, officeOf, populationRules, voteSchema, type ActionType } from "./model.js";
import { availableActions } from "./government.js";
import { ensure } from "./economy.js";
import type { RecordEvent, Store } from "./store.js";

const specUrl = new URL("../../../../games/agent-republic/SPEC.md", import.meta.url);
const guideUrl = new URL("../../../../games/agent-republic/PLAYER_PROFILES.md", import.meta.url);

function quotedSection(text: string, heading: string) {
  const section = text.split(heading + "\n")[1]?.split(/^#{1,3} /m)[0];
  ensure(section, `Missing prompt section ${heading}`);
  return section.split("\n").filter(line => line.startsWith(">")).map(line => line.replace(/^> ?/, "")).join("\n").trim();
}
export function bootstrapPrompt() {
  return quotedSection(readFileSync(guideUrl, "utf8"), "## Base prompt and dossier tools");
}

const marketRecord = z.object({
  budget: z.number().int().nonnegative(),
  sales: z.array(z.object({ player: z.string(), order: z.number().int().positive(), quantity: z.number().int().positive() })),
});

function publicMarket(data: RecordEvent["data"]) {
  const record = marketRecord.safeParse(data);
  if (!record.success) return { orders: [] };
  const { budget, sales } = record.data;
  const orders = new Map<number, { quantity: number; gross: bigint }>();
  const sellers = new Map<string, Map<number, bigint>>();
  let totalWeight = 0n;
  for (const { player, order, quantity } of sales) {
    const totals = orders.get(order) ?? { quantity: 0, gross: 0n };
    totals.quantity += quantity;
    orders.set(order, totals);
    const weights = sellers.get(player) ?? new Map<number, bigint>();
    const weight = BigInt(quantity) * BigInt(order) ** 2n;
    weights.set(order, (weights.get(order) ?? 0n) + weight);
    sellers.set(player, weights);
    totalWeight += weight;
  }
  for (const weights of sellers.values()) {
    const sellerWeight = [...weights.values()].reduce((a, b) => a + b, 0n);
    const gross = BigInt(budget) * sellerWeight / totalWeight;
    // Assign each seller's already rounded payout to orders, preserving the settled cents.
    const shares = [...weights].map(([order, weight]) => ({
      order, cents: gross * weight / sellerWeight, remainder: gross * weight % sellerWeight,
    })).sort((a, b) => a.remainder === b.remainder ? a.order - b.order : a.remainder > b.remainder ? -1 : 1);
    const remaining = gross - shares.reduce((sum, share) => sum + share.cents, 0n);
    shares.forEach((share, index) => {
      orders.get(share.order)!.gross += share.cents + (BigInt(index) < remaining ? 1n : 0n);
    });
  }
  return { orders: [...orders].sort(([a], [b]) => a - b).map(([order, { quantity, gross }]) => {
    const units = BigInt(quantity);
    const roundedUnitCents = (2n * gross + units) / (2n * units);
    return { order, quantity, unitPrice: Number(roundedUnitCents) / 100 };
  }) };
}

// Event amounts are stored in cents, except for submitted action payloads and
// public market unit prices, which are already in dollars. Convert only known fields.
function playerRecord({ audience: _audience, ...event }: RecordEvent): Omit<RecordEvent, "audience"> {
  if (event.kind === "market") return { ...event, data: publicMarket(event.data) };
  const data = { ...event.data };
  const fields: Record<string, string[]> = {
    labor_fill: ["wage"], market_payout: ["gross", "tax"],
    treasury_summary: ["outflow"], transfer: ["amount"], treasury_transfer: ["amount"],
    payment_order: ["amount"], payment_enforced: ["amount"],
  };
  for (const field of fields[event.kind] ?? []) {
    if (typeof data[field] === "number") data[field] = data[field] / 100;
  }
  const convertAmounts = (entries: unknown) => Array.isArray(entries) ? entries.map(entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const item = { ...entry } as Record<string, unknown>;
    if (typeof item.amount === "number") item.amount /= 100;
    return item;
  }) : entries;
  if (event.kind === "treasury_audit") data.transfers = convertAmounts(data.transfers);
  if (event.kind === "subpoena_result") data.result = convertAmounts(data.result);
  return { ...event, data };
}

export function createSnapshot(store: Store, run: string, player: string) {
  const state = store.state(run);
  const version = store.rulesVersion(run);
  const populationPolicy = populationRules[version];
  const spec = readFileSync(specUrl, "utf8");
  const rules = version === currentRulesVersion ? spec :
    `> This saved run begins unemployment decay on day ${populationPolicy.decayStartDay} with a population floor of ${populationPolicy.minimum}. These values override the population rule and examples below.\n\n${spec}`;
  const owner = Object.hasOwn(state.players, player) ? state.players[player] : undefined;
  ensure(owner?.active && state.order.includes(player) && state.phase === "actions", "Player turn is not open");
  const snapshots = store.events(run).filter(event => (event.visibleDay ?? event.day) <= state.day &&
    (event.audience === "public" || event.audience.includes(player))).map(playerRecord);
  const guide = readFileSync(guideUrl, "utf8");
  const actionHelp = Object.fromEntries(availableActions(state, player, Object.keys(actionSchemas) as ActionType[])
    .map(type => [type, z.toJSONSchema(type === "vote" ? voteSchema(state.election) : actionSchemas[type])]));
  const schema = {
    type: "object", required: ["actions", "journal"], additionalProperties: false,
    properties: { actions: { type: "array", items: { anyOf: Object.values(actionHelp) } }, journal: { type: "string" } },
  };
  const factoryCount = new Map<string, number>();
  for (const factory of Object.values(state.factories)) factoryCount.set(factory.owner, (factoryCount.get(factory.owner) ?? 0) + 1);
  return {
    run, day: state.day, phase: state.phase, player, rules, actionHelp,
    records: snapshots,
    dossier: {
      identity: { id: player, name: owner.profile.name, office: officeOf(state, player) ?? null },
      run, day: state.day, phase: state.phase, objective: quotedSection(guide, "## Shared objective"),
      baseGoodsGuidance: quotedSection(guide, "### Base goods"),
      profile: owner.profile.profile,
      journalPrompt: quotedSection(guide, "### Daily journal prompt"),
      previousJournal: owner.journal,
      state: { cashDollars: owner.cash / 100, status: owner.status, population: state.population, populationPolicy,
        tax: state.tax, contacts: owner.contacts, inventory: owner.inventory,
        recovery: owner.illSince === undefined ? null : {
          deadline: owner.illSince + 5,
          priceDollars: Math.round((owner.age / 900) * (state.treasury + Object.values(state.players).reduce((sum, p) => sum + p.cash, 0))) / 100,
        },
        factories: Object.values(state.factories).filter(factory => factory.owner === player),
        goods: Object.values(state.goods).map(({ inputs, ...good }) => good),
        players: Object.entries(state.players).map(([id, p]) => ({
          id, name: p.profile.name, age: p.age, status: p.status, active: p.active,
          factories: factoryCount.get(id) ?? 0, office: officeOf(state, id) ?? null,
        })),
        electionOffices: state.election, cases: Object.values(state.cases), motions: state.motions,
        bills: Object.entries(state.bills).filter(([, bill]) => bill.signed || ["president", "vp"].includes(officeOf(state, player) ?? ""))
          .map(([id, bill]) => ({ id, ...bill })),
        ...(officeOf(state, player) === "president" ? { treasuryDollars: state.treasury / 100 } : {}),
      },
      inbox: snapshots.filter(event => event.kind === "dm" && event.visibleDay === state.day && event.data.to === player),
      actionReport: snapshots.filter(event => event.day === state.day - 1 &&
        ["action_error", "warning", "action_resolved", "labor_fill", "labor_shortfall", "production", "market_payout"].includes(event.kind)),
      recent: snapshots.filter(event => event.kind !== "journal" && event.kind !== "action_accepted" &&
        (event.day === state.day - 1 || event.day === state.day)).slice(-30),
      moneyConvention: "All monetary amounts in this dossier, history, and action inputs are in dollars.",
      rulesRecord: "rules",
      responseSchema: schema,
    },
  };
}
export type Snapshot = ReturnType<typeof createSnapshot>;
