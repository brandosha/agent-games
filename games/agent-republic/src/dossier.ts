import { readFileSync } from "node:fs";
import { z } from "zod";
import { actionSchemas, officeOf, voteSchema, type ActionType } from "./model.js";
import { availableActions } from "./government.js";
import { ensure } from "./economy.js";
import type { Store } from "./store.js";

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

export function createSnapshot(store: Store, run: string, player: string) {
  const state = store.state(run);
  const owner = Object.hasOwn(state.players, player) ? state.players[player] : undefined;
  ensure(owner?.active && state.order.includes(player) && state.phase === "actions", "Player turn is not open");
  const snapshots = store.events(run).filter(event => (event.visibleDay ?? event.day) <= state.day &&
    (event.audience === "public" || event.audience.includes(player))).map(({ audience, ...event }) => event);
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
    run, day: state.day, phase: state.phase, player, rules: readFileSync(specUrl, "utf8"), actionHelp,
    records: snapshots,
    dossier: {
      identity: { id: player, name: owner.profile.name, office: officeOf(state, player) ?? null },
      run, day: state.day, phase: state.phase, objective: quotedSection(guide, "## Shared objective"),
      profile: owner.profile,
      journalPrompt: quotedSection(guide, "### Daily journal prompt"),
      previousJournal: owner.journal,
      state: { cashDollars: owner.cash / 100, status: owner.status, population: state.population,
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
      moneyConvention: "Input action amounts are dollars. Recorded historical monetary amounts are integer cents unless specified.",
      rulesRecord: "rules",
      responseSchema: schema,
    },
  };
}
export type Snapshot = ReturnType<typeof createSnapshot>;
