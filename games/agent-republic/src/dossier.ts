import { readFileSync } from "node:fs";
import { z } from "zod";
import { actionInRulesVersion, actionSchemaFor, actionSchemas, citizenSaleWeight, currentRulesVersion, maxDocumentCharacters, maxFactoryWorkers, officeOf, populationRules, type ActionType, type RulesVersion } from "./model.js";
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

function publicMarket(data: RecordEvent["data"], version: RulesVersion) {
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
    const weight = citizenSaleWeight(quantity, order, version);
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
function playerRecord({ audience: _audience, ...event }: RecordEvent, version: RulesVersion): Omit<RecordEvent, "audience"> {
  if (event.kind === "market") return { ...event, data: publicMarket(event.data, version) };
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

type LaborPrice = { tier: number; wage: number; quantity: number };

function playerRecords(events: RecordEvent[], day: number, player: string, readableDocumentIds: Set<string>, version: RulesVersion) {
  const records: ReturnType<typeof playerRecord>[] = [];
  const bidTiers = new Map<string, number>();
  const laborPrices = new Map<string, LaborPrice>();
  for (const event of events) {
    if ((event.visibleDay ?? event.day) > day) continue;
    if (event.kind === "action_accepted") {
      // Keep original document submissions for operators only. The live record follows the holder.
      if ((event.data.action as { type?: string } | undefined)?.type === "create_document") continue;
      const bid = actionSchemas.labor_bid.safeParse(event.data.action);
      if (bid.success) bidTiers.set(bid.data.factory_id, bid.data.tier);
    } else if (event.kind === "labor_fill") {
      const { factory, wage, quantity } = event.data;
      const tier = typeof factory === "string" ? bidTiers.get(factory) : undefined;
      if (tier !== undefined && typeof wage === "number" && typeof quantity === "number" && quantity > 0) {
        const key = `${tier}:${wage}`;
        const row = laborPrices.get(key) ?? { tier, wage: wage / 100, quantity: 0 };
        row.quantity += quantity;
        laborPrices.set(key, row);
      }
    }
    if (event.kind === "document_created" && !readableDocumentIds.has(String(event.data.documentId))) continue;
    if (event.audience === "public" || event.audience.includes(player)) records.push(playerRecord(event, version));
    if (event.kind === "market" && event.audience === "public") {
      // A settled market marks the end of the day's auction, including days with no hires.
      const prices = [...laborPrices.values()].sort((a, b) => b.tier - a.tier || b.wage - a.wage);
      records.push({ id: `${event.id}:labor`, day: event.day, kind: "labor_market", data: { prices } });
      bidTiers.clear();
      laborPrices.clear();
    }
  }
  return records;
}

export function createSnapshot(store: Store, run: string, player: string) {
  const state = store.state(run);
  const version = store.rulesVersion(run);
  const populationPolicy = populationRules[version];
  const spec = readFileSync(specUrl, "utf8");
  const olderDisplayRules = version >= 4
    ? "You may display order-2 and higher goods, one unit per good ID in your lifetime, with no cap by order."
    : "You may repeatedly display goods of any order and can display multiple units at once.";
  const olderLaborRules = version >= 5 ? "" : ` Bidders must be able to pay their bid for the full requested quantity. Each tier pays a uniform wage, set to the lowest winning bid if eligible demand exceeds labor supply and to the reserve otherwise. ${version === 4
    ? "Labor bids also require unreserved recipe inputs for the full requested quantity."
    : "Wages are due even if production runs short of materials."}`;
  const olderFactoryRules = "Construction costs $3 × output order × 4^n. Factory demolition and documents are unavailable. Factories have no hiring cap. Choose either manual production or labor bids each day.";
  const olderSalesGrowth = "Citizen Market sales add round(total units sold / 20) citizens for tomorrow. All units count equally.";
  const olderMarketRules = "The Citizen Market clears after production and queued transfers, with no sales cap and order² sale weight.";
  const olderTransferRules = "Cash and ordinary goods transfers settle immediately. Use queued: true for goods delivered after production. Only the document holder can read the original.";
  const rules = version === currentRulesVersion ? spec : version >= 6
    ? `> Rules for this saved run. ${olderTransferRules}${version < 9 ? ` ${olderMarketRules} New factories produce their first unit immediately.` : ""}${version < 8 ? ` ${olderSalesGrowth}` : ""}${version === 6 ? ` ${olderFactoryRules}` : ""}\n\n${spec}`
    : `> This saved run begins unemployment decay on day ${populationPolicy.decayStartDay} with a population floor of ${populationPolicy.minimum}. Housing is the source of population growth. ${olderTransferRules} ${olderMarketRules} ${olderDisplayRules}${olderLaborRules} To produce by hand, submit a name and, for a compound good, two distinct inputs to consume. To build a factory, submit its output good ID and spend one finished unit plus the construction fee. ${olderFactoryRules} These rules apply to this saved run.\n\n${spec}`;
  const owner = Object.hasOwn(state.players, player) ? state.players[player] : undefined;
  ensure(owner?.active && state.order.includes(player) && state.phase === "actions", "Player turn is not open");
  const allDocuments = Object.values(state.documents ?? {});
  const heldDocumentIds = allDocuments.filter(document => document.holder === player).map(document => document.id);
  const authoredDocumentIds = allDocuments.filter(document => document.creator === player).map(document => document.id);
  const readableDocumentIds = new Set(version >= 10 ? [...heldDocumentIds, ...authoredDocumentIds] : heldDocumentIds);
  const documents = allDocuments.filter(document => readableDocumentIds.has(document.id))
    .map(({ id, creator, createdDay, text }) => ({ id, creator, createdDay, text }));
  const snapshots = playerRecords(store.events(run), state.day, player, readableDocumentIds, version);
  const guide = readFileSync(guideUrl, "utf8");
  const actionHelp = Object.fromEntries(availableActions(state, player, Object.keys(actionSchemas) as ActionType[])
    .filter(type => actionInRulesVersion(type, version))
    .map(type => [type, z.toJSONSchema(actionSchemaFor(type, version, state.election))]));
  const schema = {
    type: "object", required: ["actions", "journal"], additionalProperties: false,
    properties: { actions: { type: "array", items: { anyOf: Object.values(actionHelp) } }, journal: { type: "string" } },
  };
  const factoryCount = new Map<string, number>();
  for (const factory of Object.values(state.factories)) factoryCount.set(factory.owner, (factoryCount.get(factory.owner) ?? 0) + 1);
  return {
    run, day: state.day, phase: state.phase, player, rules, actionHelp,
    records: snapshots,
    documents,
    dossier: {
      objective: quotedSection(guide, "## Shared objective"),
      dailyActionsGuidance: `Submit one ordered actions array and one private journal. Immediate actions such as displays and factory builds run first. Government and due court orders resolve before labor. ${version >= 10
        ? "The Citizen Market clears after labor and before production. All cash and goods transfers between players settle after production. Plan today's work without relying on incoming player transfers. Cash gifts to the Treasury settle immediately."
        : version === 9 ? "Cash and ordinary goods transfers settle immediately. The Citizen Market clears after labor and before production. Queued goods transfers settle after production."
        : "Factory and manual production follow the labor auction. Queued goods transfers settle before Citizen Market sales."} Use the day's seeded player order for ties unless a rule specifies another priority.`,
      baseGoodsGuidance: version >= 6 ? quotedSection(guide, version >= 9 ? "### Base goods" : "### Earlier factory builds") :
        "Order-1 goods are raw materials such as Wood, Stone, Water, Clay, Reeds, Copper Ore, Gold Ore, Hides, Raw Meat, Fish, and Grain. Invent other raw materials as needed. To make one by hand, submit its name without inputs.",
      factoryLaborGuidance: [
        `Building a factory burns $3 × ${version < 7 ? "output order × " : ""}4^n, where n is the number of factories you already own.`,
        version >= 6
          ? `Submit its output name and, for a compound good, two distinct input good IDs. The build consumes one of each input and yields one output unit ${version >= 9 ? "after the Citizen Market" : "immediately"}. Run one owned factory manually to make one unit without wages, using its recipe inputs.`
          : "Submit the output good ID and spend one finished unit to build. For manual production, submit a name and, for a compound good, two distinct input IDs to consume. Manual production makes one unit without wages.",
        version >= 7
          ? `You can run one factory manually even if you bid for labor for it. Manual runs follow hired production and use any recipe inputs left in stock. Each factory can hire up to ${maxFactoryWorkers} workers per day at any tier. Demolishing an owned factory cancels its queued production and removes it from the cost calculation for later builds. There is no fee or salvage.`
          : "Choose manual production or labor bids for the day.",
        "Each factory can bid once. Tier t supplies floor(opening population / 2^t) workers at a minimum wage of $0.10 × 2^t. Clear high tiers first, with no rollover, and rank higher wages first within each tier. Each worker produces one unit when the recipe inputs are available.",
        version >= 5
          ? "The bid wage is the exact wage per worker hired. Fills are limited by available workers, cash, and complete recipe input sets."
          : `You need enough cash to cover the full requested quantity at your bid wage. ${version === 4
            ? "You also need unreserved inputs for the full quantity."
            : "Wages are due for all workers hired even if inputs run short."} The tier pays one wage, the lowest winning bid when eligible demand exceeds supply, or the minimum otherwise. Labor supply can partially fill a bid.`,
        "The public labor report groups yesterday's hires by tier and paid wage and shows how many workers were hired at each wage.",
      ].join(" "),
      citizenMarketGuidance: quotedSection(guide, version >= 9 ? "### Citizen Market" : "### Earlier Citizen Markets"),
      populationGuidance: `Starting on day ${populationPolicy.decayStartDay}, unemployment reduces population by floor(unemployed / 10), down to a minimum of ${populationPolicy.minimum}. Each completed house adds two citizens for tomorrow.${version >= 8
        ? " Citizen Market sales add floor(sum(quantity sold × order) / 8) citizens for tomorrow. Sum across actual sales before rounding down."
        : version >= 6 ? ` ${olderSalesGrowth}` : ""}`,
      tradeLegacyGuidance: `Free DMs go to contacts or between sitting officials, one per recipient per day, and arrive tomorrow. Transfers to other players require contact and settle unilaterally. A public broadcast costs max($3, 0.5% of private cash) and an introduction between two of your contacts costs 2% of private cash, excluding the Treasury. You can broadcast and sponsor an introduction once each per day. A display permanently consumes its goods, earns each unit's order in legacy points, and burns $1 per point earned. ${version >= 6
        ? "Display one unit per day, at most once per good ID and up to k distinct order-k goods in your lifetime."
        : version >= 4
          ? "Display one order-2 or higher unit per day and at most once per good ID in your lifetime."
          : "One display per day can contain multiple units of any order."}`,
      governmentGuidance: "Regular elections begin on day 5 and repeat every 20 days. Vote in your daily batch. Winners take office the next morning. The VP proposes bills, the President signs them into immediate effect, and the VP can change sales tax immediately. Court orders take effect five days after announcement unless canceled. If you cannot pay an enforceable order, your available cash goes to the recipient and you go bankrupt. Pay to recover from illness by the deadline shown in your dossier, five days after falling ill.",
      ...(version >= 7 ? { documentGuidance: `Create immutable private documents of up to ${maxDocumentCharacters} characters for half the broadcast fee. Use get_record with a document ID to read the original text, creator, and creation day. ${version >= 10
        ? "You can read documents you hold or authored. Authorship does not disclose the current holder or let you take back or transfer the document. Only the holder can transfer it to a living contact."
        : "Only the holder can read the original. Transfer a document to a living contact to give them sole access to it."}` } : {}),
      journalPrompt: quotedSection(guide, "### Daily journal prompt"),
      moneyConvention: "All monetary amounts in this dossier, history, and action inputs are in dollars.",
      rulesRecord: "rules",
      run, profile: owner.profile.profile,
      identity: { id: player, name: owner.profile.name, office: officeOf(state, player) ?? null },
      day: state.day, phase: state.phase,
      state: { cashDollars: owner.cash / 100, status: owner.status, population: state.population, populationPolicy,
        tax: state.tax, contacts: owner.contacts, inventory: owner.inventory,
        ...(version >= 7 ? { documentIds: heldDocumentIds } : {}),
        ...(version >= 10 ? { authoredDocumentIds } : {}),
        ...(version >= 4 ? { displayedGoods: owner.displayedGoods ?? [] } : {}),
        recovery: owner.illSince === undefined ? null : {
          deadline: owner.illSince + 5,
          priceDollars: Math.round((owner.age / 900) * (state.treasury + Object.values(state.players).reduce((sum, p) => sum + p.cash, 0))) / 100,
        },
        factories: Object.values(state.factories).filter(factory => factory.owner === player)
          .map(factory => version >= 6 ? { ...factory, inputs: state.goods[factory.good]!.inputs } : factory),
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
      previousJournal: owner.journal,
      laborReport: snapshots.find(event => event.kind === "labor_market" && event.day === state.day - 1)?.data ?? null,
      actionReport: snapshots.filter(event => event.day === state.day - 1 &&
        ["action_error", "warning", "action_resolved", "factory_demolished", "labor_fill", "labor_shortfall", "production", "market_payout"].includes(event.kind)),
      recent: snapshots.filter(event => event.kind !== "journal" && event.kind !== "action_accepted" && event.kind !== "labor_market" &&
        (event.day === state.day - 1 || event.day === state.day)).slice(-30),
      responseSchema: schema,
    },
  };
}
export type Snapshot = ReturnType<typeof createSnapshot>;
