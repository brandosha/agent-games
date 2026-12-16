import { z } from "zod";

export const offices = ["president", "vp", "judge"] as const;
export type Office = typeof offices[number];
export const phases = ["actions", "resolve", "replacement"] as const;
export type Phase = typeof phases[number];
export const populationRules = {
  2: { minimum: 0, decayStartDay: 5 },
  3: { minimum: 100, decayStartDay: 1 },
  4: { minimum: 100, decayStartDay: 1 },
  5: { minimum: 100, decayStartDay: 1 },
  6: { minimum: 100, decayStartDay: 1 },
  7: { minimum: 100, decayStartDay: 1 },
  8: { minimum: 100, decayStartDay: 1 },
  9: { minimum: 100, decayStartDay: 1 },
  10: { minimum: 100, decayStartDay: 1 },
} as const;
export type RulesVersion = keyof typeof populationRules;
export const currentRulesVersion: RulesVersion = 10;
export const maxFactoryWorkers = 15;
export const maxCitizenSales = 15;
export function citizenSaleWeight(quantity: number, order: number, version: RulesVersion) {
  return BigInt(quantity) * BigInt(order) ** (version >= 9 ? 3n : 2n);
}
export const maxDocumentCharacters = 4000;
const profileIdentity = z.strictObject({
  id: z.string().regex(/^[\w-]{1,60}$/).refine(id => !["treasury", "__proto__", "constructor", "prototype"].includes(id)),
  name: z.string().min(1),
});
export const profileSchema = profileIdentity.extend({ profile: z.string().min(1) });
export type Profile = z.infer<typeof profileSchema>;

const legacyProfileSchema = profileIdentity.extend({
  principle: z.string().min(1), ambition: z.string().min(1),
  reluctance: z.string().min(1), allies: z.string().min(1), pastime: z.string().min(1),
}).transform(({ id, name, principle, ambition, reluctance, allies, pastime }) => ({
  id, name, profile: [
    `Public principle. ${principle}`,
    `Private ambition. ${ambition}`,
    `Reluctance. ${reluctance}`,
    `Need for allies. ${allies}`,
    `Pastime. ${pastime}`,
  ].join("\n"),
}));
const savedProfileSchema = z.union([profileSchema, legacyProfileSchema]);
export function restoreProfile(value: unknown): Profile {
  return savedProfileSchema.parse(value);
}
export type Player = {
  profile: Profile; age: number; cash: number; inventory: Record<string, number>;
  contacts: string[]; status: number; active: boolean; journal: string; illSince?: number;
  displayedGoods?: string[];
};
export type Good = { id: string; name: string; order: number; tier: number; inputs: string[] };
export type Factory = { id: string; owner: string; good: string; created: number };
export type GameDocument = Readonly<{ id: string; creator: string; createdDay: number; text: string }> & { holder: string | null };
export type Case = { id: string; filer: string; plaintiffs: string[]; defendants: string[]; claim: string; open: boolean };
export type CourtOrder = {
  id: string; caseId: string; due: number; kind: "payment" | "ruling" | "transfer_subpoena" | "factory_subpoena";
  status: "pending" | "served" | "cancelled"; payer?: string; recipient?: string; amount?: number;
  description?: string; target?: string; transactionDay?: number;
};
export type Event = {
  kind: string; day: number; visibleDay?: number; audience: "public" | string[];
  data: Record<string, unknown>;
};
export type State = {
  day: number; seed: number; rng: number; population: number; treasury: number; tax: number; phase: Phase;
  players: Record<string, Player>; order: string[]; offices: Partial<Record<Office, string>>;
  election: Office[]; special: Office[]; goods: Record<string, Good>; factories: Record<string, Factory>;
  documents?: Record<string, GameDocument>;
  newFactoryUnits?: { player: string; good: string }[];
  cases: Record<string, Case>; orders: CourtOrder[]; bills: Record<string, { text: string; signed: boolean }>;
  motions: Record<string, { target: string; office: Office; proposer: string; official: boolean; day: number; votes: string[] }>;
  serial: number; housing: number; audit: { day: number; recipient: string; amount: number }[];
  duePayments: string[]; agingQueue: string[]; resolveStep: "government" | "court" | "market" | "aging";
  replacement?: string; replacementResume?: "resolve";
  accepted: SavedAction[];
};
export type SavedAction = { player: string; index: number; action: Action };
const id = z.string().min(1);
const text = z.string().min(1);
const qty = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const cash = z.number().positive().max(Number.MAX_SAFE_INTEGER / 100);
const tax = z.number().min(0).max(1);
export function voteSchema(contested: readonly Office[] = offices) {
  return z.strictObject({
    type: z.literal("vote"),
    votes: z.strictObject(Object.fromEntries(contested.map(office => [office, id.optional()]))),
  });
}
export const actionSchemas = {
  vote: voteSchema(),
  dm: z.strictObject({ type: z.literal("dm"), to: id, text }),
  broadcast: z.strictObject({ type: z.literal("broadcast"), text }),
  create_document: z.strictObject({
    type: z.literal("create_document"),
    text: text.refine(value => Array.from(value).length <= maxDocumentCharacters,
      `Document text must be at most ${maxDocumentCharacters} characters`).meta({ maxLength: maxDocumentCharacters }),
  })
    .describe("Create an immutable private document for half the broadcast fee. Its ID is listed in your next dossier if you still hold it."),
  transfer_document: z.strictObject({ type: z.literal("transfer_document"), to: id, document_id: id })
    .describe("Give a document you currently hold to a living social contact. Only the new holder can read it."),
  introduce: z.strictObject({ type: z.literal("introduce"), first: id, second: id }),
  transfer: z.strictObject({
    type: z.literal("transfer"), to: id, amount: cash.optional(),
    good: id.optional(), quantity: qty.optional(), queued: z.boolean().optional(),
  }),
  display: z.strictObject({ type: z.literal("display"), good: id, quantity: qty }),
  recover: z.strictObject({ type: z.literal("recover") }),
  build_factory: z.strictObject({ type: z.literal("build_factory"), good: id }),
  demolish_factory: z.strictObject({ type: z.literal("demolish_factory"), factory_id: id })
    .describe("Permanently remove one of your factories immediately, without a fee or salvage. Any production queued for it today is canceled."),
  manual_production: z.strictObject({ type: z.literal("manual_production"), name: text, inputs: z.array(id).length(2).optional() }),
  labor_bid: z.strictObject({ type: z.literal("labor_bid"), factory_id: id, tier: qty, quantity: qty, max_bid: cash }),
  sell: z.strictObject({ type: z.literal("sell"), good: id, quantity: qty }),
  file_case: z.strictObject({ type: z.literal("file_case"), defendants: z.array(id).min(1), plaintiffs: z.array(id).optional(), claim: text, republic: z.boolean().optional() }),
  declare: z.strictObject({ type: z.literal("declare"), case_id: id, text, republic: z.boolean().optional() }),
  treasury_transfer: z.strictObject({ type: z.literal("treasury_transfer"), to: id, amount: cash }),
  build_housing: z.strictObject({ type: z.literal("build_housing"), quantity: qty }),
  propose_bill: z.strictObject({ type: z.literal("propose_bill"), text }),
  sign_bill: z.strictObject({ type: z.literal("sign_bill"), bill_id: id }),
  set_tax: z.strictObject({ type: z.literal("set_tax"), rate: tax }),
  resign: z.strictObject({ type: z.literal("resign") }),
  propose_impeachment: z.strictObject({ type: z.literal("propose_impeachment"), target: id }),
  ratify_impeachment: z.strictObject({ type: z.literal("ratify_impeachment"), motion_id: id }),
  close_case: z.strictObject({ type: z.literal("close_case"), case_id: id, description: text }),
  ruling: z.strictObject({ type: z.literal("ruling"), case_id: id, description: text }),
  payment_order: z.strictObject({ type: z.literal("payment_order"), case_id: id, payer: id, recipient: id, amount: cash }),
  cancel_order: z.strictObject({ type: z.literal("cancel_order"), case_id: id, order_id: id }),
  transfer_subpoena: z.strictObject({ type: z.literal("transfer_subpoena"), case_id: id, target: id, day: qty }),
  factory_subpoena: z.strictObject({ type: z.literal("factory_subpoena"), case_id: id, target: id }),
};
export type ActionType = keyof typeof actionSchemas;
export function actionInRulesVersion(type: ActionType, version: RulesVersion) {
  return version >= 7 || (type !== "demolish_factory" && type !== "create_document" && type !== "transfer_document");
}
const factoryConstructionSchema = z.strictObject({
  type: z.literal("build_factory"), name: text, inputs: z.array(id).length(2).optional(),
}).describe("Build a factory and receive its first unit. For an order-1 good, supply its name. For a recipe, supply a name and two distinct input good IDs; construction consumes one of each.");
const manualFactorySchema = z.strictObject({ type: z.literal("manual_production"), factory_id: id })
  .describe("Run one of your factories to make one unit without hiring labor. Supply its usual inputs from inventory.");
export type Action = z.infer<(typeof actionSchemas)[ActionType] | typeof factoryConstructionSchema | typeof manualFactorySchema>;
export function actionSchemaFor(type: ActionType, version: RulesVersion, election: readonly Office[]) {
  if (type === "vote") return voteSchema(election);
  if (type === "transfer" && version >= 10) return actionSchemas.transfer.omit({ queued: true })
    .describe("Send cash or goods to a living contact after production. Cash gifts to the Treasury settle immediately.");
  if (type === "create_document" && version >= 10) return actionSchemas.create_document
    .describe("Create an immutable private document for half the broadcast fee. Its ID appears in your authored document list, and you can reread it after transferring it.");
  if (type === "transfer_document" && version >= 10) return actionSchemas.transfer_document
    .describe("Give a document you hold to a living contact. The creator can still read it. Only the holder can transfer it again.");
  if (type === "build_factory" && version >= 6) return version >= 9
    ? factoryConstructionSchema.describe("Build a factory by name. A compound factory consumes one unit of each of two distinct inputs. The first output unit arrives after today's Citizen Market.")
    : factoryConstructionSchema;
  if (type === "sell" && version >= 9) return actionSchemas.sell
    .describe(`Commit goods from stock before production, excluding reserved factory inputs. An individual player can sell up to ${maxCitizenSales} units per day across all goods.`);
  if (type === "manual_production" && version >= 6) return version >= 7
    ? manualFactorySchema.describe("Run one owned factory manually per day, even if that factory also bids for labor. The extra unit uses the usual recipe inputs and costs no wages.")
    : manualFactorySchema;
  if (type === "display" && version >= 4) return actionSchemas.display.extend({ quantity: z.literal(1) })
    .describe(version >= 6
      ? "Display one unit of a good you have never displayed before. Your lifetime limit is k distinct goods of order k, including one order-1 good."
      : "Display one unit of an order-2 or higher good you have never displayed before.");
  if (type === "labor_bid" && version >= 5) return actionSchemas.labor_bid
    .describe("Within a tier, higher bids fill first. max_bid is the exact wage in dollars per worker hired. Available labor, cash, and recipe inputs may each limit the fill." +
      (version >= 7 ? ` Each factory can hire at most ${maxFactoryWorkers} workers per day.` : ""));
  if (type === "labor_bid" && version >= 4) return actionSchemas.labor_bid
    .describe("Have enough unreserved recipe materials for the full requested output when bidding. Tier-1 production needs no materials.");
  return actionSchemas[type];
}
export const submissionSchema = z.strictObject({ actions: z.array(z.unknown()), journal: z.string() });

export const cents = (dollars: number) => Math.round((dollars + Number.EPSILON * dollars) * 100);
export function random(state: State): number {
  state.rng = (Math.imul(1664525, state.rng) + 1013904223) >>> 0;
  return state.rng / 2 ** 32;
}

export function shuffle<T>(state: State, items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random(state) * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}
export function createPlayer(state: State, profile: Profile, founder: boolean): Player {
  return {
    profile, cash: 100 * (founder ? 100 : Math.max(100, state.population)),
    age: 20 + Math.floor(random(state) * (founder ? 56 : 21)),
    inventory: {}, contacts: [], status: 0, active: true, journal: "",
  };
}
export function initialize(seed: number, profiles: Profile[]): State {
  const state: State = {
    seed, rng: seed >>> 0, day: 1, population: 100, treasury: 0, tax: 0, phase: "actions",
    players: {}, offices: {}, order: [], election: [], special: [], goods: {}, factories: {},
    cases: {}, orders: [], bills: {}, motions: {}, serial: 0, audit: [], housing: 0,
    duePayments: [], agingQueue: [], accepted: [], resolveStep: "government",
  };
  for (const profile of profiles) state.players[profile.id] = createPlayer(state, profile, true);
  for (const pair of ["AB", "BC", "CA", "DE", "EF", "FD", "HI", "IJ", "JH", "AD", "CF", "FH", "EG", "GI", "BG"]) {
    connect(state, profiles[pair.charCodeAt(0) - 65]!.id, profiles[pair.charCodeAt(1) - 65]!.id);
  }
  state.order = shuffle(state, activeIds(state));
  return state;
}
export function activeIds(state: State) { return Object.keys(state.players).filter(id => state.players[id]?.active); }
export function officeOf(state: State, id: string) { return offices.find(office => state.offices[office] === id); }
export function connect(state: State, a: string, b: string) {
  state.players[a]!.contacts.push(b);
  state.players[b]!.contacts.push(a);
}
export function nextId(state: State, prefix: string) { return `${prefix}-${++state.serial}`; }
