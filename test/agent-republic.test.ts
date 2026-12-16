import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createSnapshot } from "../games/agent-republic/src/dossier.js";
import { resolveMarket } from "../games/agent-republic/src/economy.js";
import { eliminate } from "../games/agent-republic/src/government.js";
import { Store } from "../games/agent-republic/src/store.js";
import type { Event, SavedAction, State } from "../games/agent-republic/src/model.js";

const profiles = Array.from({ length: 10 }, (_, n) => ({
  id: `p${n}`, name: `Player ${n}`, profile: "You want to create jobs, avoid waste, find suppliers, and play chess.",
}));
const run = "valley";
const submission = (actions: unknown[] = [], journal = "") => JSON.stringify({ actions, journal });

test("factory construction discovers recipes, produces the first unit, and protects the recipe from buyers", () => {
  const db = new Store(":memory:");
  try {
    db.init(run, 42, profiles);
    const supplier = db.state(run).players.p0!.contacts[0]!;
    const build = (name: string, inputs?: string[]) => ({ type: "build_factory", name, inputs });
    const manual = (factory_id: string) => ({ type: "manual_production", factory_id });
    const transfer = (to: string, good: string) => ({ type: "transfer", to, good, quantity: 1 });
    const woodId = createHash("sha256").update("base:wood").digest("hex");
    db.submit(run, 1, "actions", "p0", submission([build("Wood"), { type: "sell", good: woodId, quantity: 1 }]));
    db.submit(run, 1, "actions", supplier, submission([build("Stone")]));
    db.advance(run, true);
    const first = db.state(run);
    const wood = Object.values(first.goods).find(good => good.name === "Wood")!.id;
    const stone = Object.values(first.goods).find(good => good.name === "Stone")!.id;
    const woodFactory = Object.values(first.factories).find(factory => factory.good === wood)!.id;
    const stoneFactory = Object.values(first.factories).find(factory => factory.good === stone)!.id;
    assert.equal(first.players.p0!.inventory[wood], 1);
    assert.equal(first.players.p0!.cash, 9700);
    assert.deepEqual(db.events(run).find(event => event.kind === "market")?.data.sales, []);

    db.submit(run, 2, "actions", "p0", submission([manual(woodFactory), manual(woodFactory)]));
    db.submit(run, 2, "actions", supplier, submission([transfer("p0", stone), manual(stoneFactory)]));
    db.advance(run, true);
    db.submit(run, 3, "actions", "p0", submission([
      { type: "manual_production", name: "Panel", inputs: [wood, stone] },
      build("Invalid", [wood, wood]), build("Panel", [wood, stone]),
    ]));
    db.submit(run, 3, "actions", supplier, submission([transfer("p0", stone)]));
    db.advance(run, true);
    const afterBuild = db.state(run);
    const panel = Object.values(afterBuild.goods).find(good => good.name === "Panel")!.id;
    const panelFactory = Object.values(afterBuild.factories).find(factory => factory.good === panel)!.id;
    assert.deepEqual(afterBuild.players.p0!.inventory, { [wood]: 1, [stone]: 1, [panel]: 1 });
    assert.equal(afterBuild.players.p0!.cash, 8500);
    assert.equal(Object.keys(afterBuild.factories).length, 3);
    const builderDossier = createSnapshot(db, run, "p0").dossier;
    assert.deepEqual(builderDossier.state.factories.find(factory => factory.id === panelFactory),
      { ...afterBuild.factories[panelFactory], inputs: [wood, stone].sort() });

    db.submit(run, 4, "actions", "p0", submission([transfer(supplier, panel), manual(panelFactory)]));
    db.advance(run, true);
    db.submit(run, 5, "actions", supplier, submission([{ type: "build_factory", good: panel }, manual(panelFactory)]));
    db.advance(run, true);
    const next = db.state(run);
    assert.deepEqual(next.players.p0!.inventory, { [panel]: 1 });
    assert.deepEqual(next.players[supplier]!.inventory, { [panel]: 1 });
    assert.equal(Object.keys(next.factories).length, 3);
    const buyer = createSnapshot(db, run, supplier);
    assert.deepEqual(buyer.dossier.state.goods.find(good => good.id === panel), { id: panel, name: "Panel", order: 2, tier: 2 });
    assert.ok(!buyer.records.some(event => event.day === 3 && event.kind === "action_accepted" &&
      (event.data.action as { type?: string })?.type === "build_factory"));
    assert.equal(buyer.dossier.actionReport.filter(event => event.kind === "action_error").length, 2);
    assert.ok(db.verifyReplay(run).matched);
  } finally {
    db.close();
  }
});

test("new runs apply day-one decay with a floor of 100 before adding housing", () => {
  const db = new Store(":memory:");
  try {
    const { rulesVersion } = db.init(run, 42, profiles);
    assert.equal(rulesVersion, 10);
    assert.deepEqual(createSnapshot(db, run, "p0").dossier.state.populationPolicy, { minimum: 100, decayStartDay: 1 });
    const aboveFloor = db.state(run);
    aboveFloor.population = 120;
    resolveMarket(aboveFloor, [], "fixture", () => {}, 8);
    assert.equal(aboveFloor.population, 109);

    const withHousing = db.state(run);
    withHousing.population = 108;
    withHousing.housing = 2;
    resolveMarket(withHousing, [], "fixture", () => {}, 8);
    assert.equal(withHousing.population, 104);
    assert.equal(db.advance(run, true).population, 100);
    assert.equal(db.verifyReplay(run).matched, true);
  } finally {
    db.close();
  }
});

test("a document's creator can reread the original while transfer rights follow the holder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "republic-documents-"));
  const db = new Store(":memory:");
  const clients: Client[] = [];
  try {
    db.init(run, 42, profiles);
    const text = "🪶".repeat(4000);
    const recipient = db.state(run).players.p0!.contacts[0]!;
    assert.ok(!db.state(run).players.p0!.contacts.includes("p9"));
    db.submit(run, 1, "actions", "p0", submission([
      { type: "create_document", text: `${text}x` }, { type: "create_document", text },
    ]));
    db.advance(run, true);
    const original = { id: "document-1", creator: "p0", createdDay: 1, text };
    assert.equal(db.state(run).players.p0!.cash, 9750);
    assert.equal(db.state(run).treasury, 0);
    const creator = createSnapshot(db, run, "p0");
    assert.deepEqual(creator.documents, [original]);
    const textSchema = creator.actionHelp.create_document?.properties?.text;
    assert.ok(textSchema && typeof textSchema === "object");
    assert.equal(textSchema.maxLength, 4000);
    assert.ok(creator.dossier.actionReport.some(event => event.data.reason === "text: Document text must be at most 4000 characters"));
    const transfer = (to: string) => ({ type: "transfer_document", to, document_id: original.id });
    db.submit(run, 2, "actions", "p0", submission([transfer("p9"), transfer(recipient), transfer(recipient)]));
    db.advance(run, true);

    const former = createSnapshot(db, run, "p0");
    const holder = createSnapshot(db, run, recipient);
    assert.equal(former.dossier.actionReport.filter(event => event.kind === "action_error").length, 2);
    assert.deepEqual(former.dossier.state.documentIds, []);
    assert.deepEqual(former.dossier.state.authoredDocumentIds, [original.id]);
    assert.deepEqual(holder.dossier.state.documentIds, [original.id]);
    assert.ok(!JSON.stringify(former.records).includes(text));
    assert.ok(!JSON.stringify(holder.dossier).includes(text));
    assert.ok(!JSON.stringify(createSnapshot(db, run, "p9")).includes(original.id));

    db.submit(run, 3, "actions", recipient, submission([transfer("p2")]));
    db.advance(run, true);
    const formerHolder = createSnapshot(db, run, recipient);
    assert.deepEqual(formerHolder.documents, []);
    assert.deepEqual(createSnapshot(db, run, "p2").dossier.state.documentIds, [original.id]);
    for (const snapshot of [former, holder, formerHolder]) {
      const file = join(dir, `${snapshot.player}-${snapshot.day}.json`);
      writeFileSync(file, JSON.stringify(snapshot));
      const client = new Client({ name: "republic-documents", version: "1" });
      clients.push(client);
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL("../games/agent-republic/src/mcp.js", import.meta.url))],
        env: { AGENT_REPUBLIC_PLAYER: snapshot.player, AGENT_REPUBLIC_SNAPSHOT: file },
      }));
    }
    const request = { name: "get_record", arguments: { id: original.id } };
    for (const client of clients.slice(0, 2)) {
      const result = await client.callTool(request);
      assert.deepEqual(JSON.parse((result.content as { text: string }[])[0]!.text), original);
    }
    assert.equal((await clients[2]!.callTool(request)).isError, true);
    assert.ok(db.verifyReplay(run).matched);
    const state = db.state(run);
    eliminate(state, "p2", "illness", () => {}, 10);
    assert.deepEqual(state.documents?.[original.id], { ...original, holder: null });
  } finally {
    await Promise.all(clients.map(client => client.close()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("demolition cancels queued production and immediately reduces the cost of the next build", () => {
  const db = new Store(":memory:");
  try {
    db.init(run, 42, profiles);
    db.submit(run, 1, "actions", "p0", submission([
      { type: "build_factory", name: "Wood" }, { type: "build_factory", name: "Stone" },
    ]));
    db.advance(run, true);
    const [wood, stone] = Object.values(db.state(run).factories);
    const demolition = (factory_id: string) => ({ type: "demolish_factory", factory_id });
    db.submit(run, 2, "actions", "p0", submission([
      { type: "labor_bid", factory_id: wood!.id, tier: 1, quantity: 15, max_bid: 1 },
      { type: "manual_production", factory_id: wood!.id },
      demolition(wood!.id), demolition(wood!.id), { type: "build_factory", name: "Clay" },
    ]));
    db.submit(run, 2, "actions", "p1", submission([demolition(stone!.id)]));
    db.advance(run, true);
    const state = db.state(run);
    assert.equal(state.factories[wood!.id], undefined);
    assert.equal(state.factories[stone!.id]?.owner, "p0");
    assert.equal(state.players.p0!.inventory[wood!.good], 1);
    assert.equal(state.players.p0!.cash, 7300);
    assert.equal(Object.keys(state.factories).length, 2);
    const snapshot = createSnapshot(db, run, "p0");
    assert.ok(snapshot.actionHelp.demolish_factory);
    assert.equal(snapshot.dossier.actionReport.filter(event => event.kind === "warning" && event.data.factory === wood!.id).length, 2);
    assert.ok(snapshot.dossier.actionReport.some(event => event.kind === "factory_demolished" && event.data.factory === wood!.id));
    assert.ok(!db.events(run).some(event => event.kind === "labor_fill"));
    assert.ok(db.verifyReplay(run).matched);
  } finally {
    db.close();
  }
});

test("version 7 caps each factory at 15 workers and allows an extra manual unit at the same factory", () => {
  const db = new Store(":memory:");
  try {
    for (const version of [6, 7] as const) {
      const fixture = `factory-rules-${version}`;
      db.init(fixture, 42, profiles, undefined, version);
      const state = db.state(fixture);
      state.goods = {
        wood: { id: "wood", name: "Wood", order: 1, tier: 1, inputs: [] },
        stone: { id: "stone", name: "Stone", order: 1, tier: 1, inputs: [] },
        panel: { id: "panel", name: "Panel", order: 2, tier: 2, inputs: ["wood", "stone"] },
      };
      state.factories = {
        sawmill: { id: "sawmill", owner: "p0", good: "wood", created: 1 },
        workshop: { id: "workshop", owner: "p0", good: "panel", created: 2 },
        rival: { id: "rival", owner: "p1", good: "panel", created: 3 },
      };
      state.players.p0!.inventory = { wood: 25, stone: 25 };
      state.players.p1!.inventory = { wood: 25, stone: 25 };
      db.db.prepare("UPDATE republic_runs SET state = ? WHERE id = ?").run(JSON.stringify(state), fixture);
      const bid = (factory_id: string, tier: number, max_bid: number) => ({ type: "labor_bid", factory_id, tier, max_bid, quantity: 50 });
      db.submit(fixture, 1, "actions", "p0", submission([
        bid("workshop", 2, 0.5), bid("sawmill", 1, 0.3),
        { type: "manual_production", factory_id: "workshop" },
        { type: "manual_production", factory_id: "sawmill" },
      ]));
      db.submit(fixture, 1, "actions", "p1", submission([bid("rival", 2, 0.4)]));
      db.advance(fixture, true);
      const fills = db.events(fixture).filter(event => event.kind === "labor_fill").map(event => event.data.quantity);
      const results = db.state(fixture);
      assert.deepEqual(fills, version === 7 ? [15, 10, 15] : [25, 50]);
      assert.deepEqual(results.players.p0!.inventory, version === 7 ? { wood: 24, stone: 9, panel: 16 } : { wood: 50, panel: 25 });
      assert.equal(results.players.p0!.cash, version === 7 ? 8800 : 7250);
      const report = createSnapshot(db, fixture, "p0").dossier.actionReport;
      assert.equal(report.filter(event => event.kind === "action_error").length, version === 7 ? 1 : 2);
    }
  } finally {
    db.close();
  }
});

test("saved version 5 runs allow one lifetime display per good ID starting at order 2", () => {
  const db = new Store(":memory:");
  try {
    db.init(run, 42, profiles, undefined, 5);
    const state = db.state(run);
    state.goods = {
      wood: { id: "wood", name: "Wood", order: 1, tier: 1, inputs: [] },
      panel: { id: "panel", name: "Panel", order: 2, tier: 2, inputs: ["wood", "reeds"] },
      brick: { id: "brick", name: "Brick", order: 2, tier: 2, inputs: ["clay", "water"] },
    };
    state.players.p0!.inventory = { wood: 1, panel: 2, brick: 1 };
    state.players.p1!.inventory = { panel: 1 };
    db.db.prepare("UPDATE republic_runs SET state = ? WHERE id = ?").run(JSON.stringify(state), run);
    const display = (good: string, quantity = 1) => ({ type: "display", good, quantity });
    db.submit(run, 1, "actions", "p0", submission([display("wood"), display("panel", 2), display("panel")]));
    db.advance(run, true);
    assert.equal(db.state(run).players.p0!.cash, 9800);
    assert.deepEqual(db.state(run).players.p0!.inventory, { wood: 1, panel: 1, brick: 1 });
    const firstDossier = createSnapshot(db, run, "p0").dossier;
    assert.deepEqual(firstDossier.state.displayedGoods, ["panel"]);
    assert.ok(firstDossier.actionReport.some(event => event.data.reason === "Order-1 goods cannot be displayed"));
    assert.equal(firstDossier.actionReport.filter(event => event.kind === "action_error").length, 2);

    db.submit(run, 2, "actions", "p0", submission([display("panel"), display("brick")]));
    db.submit(run, 2, "actions", "p1", submission([display("panel")]));
    db.advance(run, true);
    const next = db.state(run);
    assert.equal(next.players.p0!.cash, 9600);
    assert.equal(next.players.p0!.status, 4);
    assert.deepEqual(next.players.p0!.inventory, { wood: 1, panel: 1 });
    assert.equal(next.players.p1!.status, 2);
    assert.deepEqual(next.players.p0!.displayedGoods, ["panel", "brick"]);
    assert.deepEqual(next.players.p1!.displayedGoods, ["panel"]);
  } finally {
    db.close();
  }
});

test("population growth uses settled sales after decay and alongside housing under each rules version", () => {
  const db = new Store(":memory:");
  try {
    db.init(run, 42, profiles);
    const sales: SavedAction[] = ["wood", "panel", "mosaic"].map((good, index) => ({
      player: "p0", index, action: { type: "sell", good, quantity: 100 },
    }));
    const cases = [
      [5, 9, 21, 0, 104],
      [6, 9, 0, 0, 104], [6, 9, 1, 0, 105], [6, 9, 20, 0, 105], [6, 9, 21, 0, 106],
      [7, 6, 1, 0, 104],
      [8, 5, 1, 0, 104], [8, 6, 1, 0, 105], [8, 4, 0, 1, 105], [8, 12, 2, 0, 106],
    ] as const;
    for (const [version, woodUnits, panelUnits, mosaicUnits, expected] of cases) {
      const state = db.state(run);
      state.population = 108;
      state.housing = 2;
      state.goods = {
        wood: { id: "wood", name: "Wood", order: 1, tier: 1, inputs: [] },
        panel: { id: "panel", name: "Panel", order: 2, tier: 2, inputs: ["wood", "reeds"] },
        mosaic: { id: "mosaic", name: "Mosaic", order: 4, tier: 3, inputs: ["panel", "tile"] },
      };
      state.players.p0!.inventory = { wood: woodUnits, panel: panelUnits, mosaic: mosaicUnits };
      resolveMarket(state, sales, "fixture", (kind, _audience, data) => {
        if (kind === "market") assert.equal(data.budget, 10800);
      }, version);
      assert.equal(state.population, expected, `version ${version} after selling ${woodUnits} wood, ${panelUnits} panels, and ${mosaicUnits} mosaics`);
    }
  } finally {
    db.close();
  }
});

test("incoming player cash and goods cannot fund same-day hiring or a factory build", () => {
  const db = new Store(":memory:");
  try {
    db.init(run, 42, profiles);
    db.submit(run, 1, "actions", "p0", submission([{ type: "build_factory", name: "Wood" }]));
    db.submit(run, 1, "actions", "p1", submission([{ type: "build_factory", name: "Stone" }]));
    db.advance(run, true);
    const state = db.state(run);
    const factory = Object.values(state.factories).find(item => item.owner === "p0")!;
    const stone = Object.values(state.goods).find(item => item.name === "Stone")!.id;
    const build = { type: "build_factory", name: "Panel", inputs: [factory.good, stone] };
    db.submit(run, 2, "actions", "p0", submission([
      { type: "transfer", to: "treasury", amount: 97 }, build,
      { type: "labor_bid", factory_id: factory.id, tier: 1, quantity: 5, max_bid: 1 },
    ]));
    db.submit(run, 2, "actions", "p1", submission([
      { type: "transfer", to: "p0", amount: 20, queued: true },
      { type: "transfer", to: "p0", amount: 20 },
      { type: "transfer", to: "p0", good: stone, quantity: 1 },
    ]));
    db.advance(run, true);
    const afterTransfers = db.state(run);
    assert.equal(afterTransfers.treasury, 9700);
    assert.equal(afterTransfers.players.p0!.cash, 2000);
    assert.equal(afterTransfers.players.p0!.inventory[stone], 1);
    assert.ok(!db.events(run).some(event => event.day === 2 && event.kind === "labor_fill"));
    assert.ok(!Object.values(afterTransfers.goods).some(good => good.name === "Panel"));
    const transferSchema = createSnapshot(db, run, "p0").actionHelp.transfer;
    assert.ok(transferSchema?.properties && !Object.hasOwn(transferSchema.properties, "queued"));
    db.submit(run, 3, "actions", "p0", submission([build]));
    db.advance(run, true);
    assert.ok(Object.values(db.state(run).goods).some(good => good.name === "Panel"));
    assert.ok(db.verifyReplay(run).matched);
  } finally {
    db.close();
  }
});

test("citizens buy at most 15 units per player before production and pay by cubic order", () => {
  const db = new Store(":memory:");
  try {
    db.init(run, 42, profiles);
    const state = db.state(run);
    state.goods = {
      wood: { id: "wood", name: "Wood", order: 1, tier: 1, inputs: [] },
      stone: { id: "stone", name: "Stone", order: 1, tier: 1, inputs: [] },
      panel: { id: "panel", name: "Panel", order: 2, tier: 2, inputs: ["wood", "stone"] },
    };
    state.factories.workshop = { id: "workshop", owner: "p0", good: "panel", created: 1 };
    state.players.p0!.inventory = { wood: 16, stone: 3, panel: 12 };
    state.players.p1!.inventory = { wood: 1 };
    db.db.prepare("UPDATE republic_runs SET state = ? WHERE id = ?").run(JSON.stringify(state), run);
    const sell = (good: string) => ({ type: "sell", good, quantity: 25 });
    db.submit(run, 1, "actions", "p0", submission([
      { type: "labor_bid", factory_id: "workshop", tier: 2, quantity: 3, max_bid: 0.4 },
      sell("wood"), sell("panel"),
      { type: "transfer", to: "p1", good: "panel", quantity: 1 },
    ]));
    db.submit(run, 1, "actions", "p1", submission([sell("wood"), sell("panel")]));
    db.advance(run, true);

    const events = db.events(run);
    const market = events.find(event => event.kind === "market");
    assert.equal(market?.data.budget, 10120);
    assert.ok(events.findIndex(event => event.kind === "market") < events.findIndex(event => event.kind === "production"));
    assert.equal(events.find(event => event.kind === "market_payout" && event.data.player === "p0")?.data.gross, 9782);
    assert.equal(events.find(event => event.kind === "market_payout" && event.data.player === "p1")?.data.gross, 337);
    assert.deepEqual(db.state(run).players.p0!.inventory, { panel: 12 });
    assert.deepEqual(db.state(run).players.p1!.inventory, { panel: 1 });
    const observer = createSnapshot(db, run, "p2");
    assert.deepEqual(observer.records.find(event => event.kind === "market")?.data, { orders: [
      { order: 1, quantity: 14, unitPrice: 3.37 }, { order: 2, quantity: 2, unitPrice: 26.99 },
    ] });
  } finally {
    db.close();
  }
});

test("new runs apply independent lifetime display caps for each player and good order", () => {
  const db = new Store(":memory:");
  try {
    db.init(run, 42, profiles);
    const state = db.state(run);
    state.goods = {
      wood: { id: "wood", name: "Wood", order: 1, tier: 1, inputs: [] },
      reeds: { id: "reeds", name: "Reeds", order: 1, tier: 1, inputs: [] },
      stone: { id: "stone", name: "Stone", order: 1, tier: 1, inputs: [] },
      panel: { id: "panel", name: "Panel", order: 2, tier: 2, inputs: ["wood", "reeds"] },
      brick: { id: "brick", name: "Brick", order: 2, tier: 2, inputs: ["wood", "stone"] },
      tile: { id: "tile", name: "Tile", order: 2, tier: 2, inputs: ["reeds", "stone"] },
      mosaic: { id: "mosaic", name: "Mosaic", order: 4, tier: 3, inputs: ["panel", "tile"] },
    };
    state.players.p0!.inventory = { wood: 1, reeds: 1, panel: 2, brick: 1, tile: 1, mosaic: 1 };
    state.players.p1!.inventory = { wood: 1, tile: 1 };
    db.db.prepare("UPDATE republic_runs SET state = ? WHERE id = ?").run(JSON.stringify(state), run);
    const display = (good: string) => ({ type: "display", good, quantity: 1 });
    db.submit(run, 1, "actions", "p0", submission([display("wood")]));
    db.advance(run, true);
    db.submit(run, 2, "actions", "p0", submission([display("reeds"), display("panel")]));
    db.advance(run, true);
    const report = createSnapshot(db, run, "p0").dossier.actionReport;
    assert.ok(report.some(event => event.data.reason === "Lifetime display limit reached for order 1"));
    db.submit(run, 3, "actions", "p0", submission([display("panel"), display("brick")]));
    db.submit(run, 3, "actions", "p1", submission([display("wood")]));
    db.advance(run, true);
    db.submit(run, 4, "actions", "p0", submission([display("tile"), display("mosaic")]));
    db.submit(run, 4, "actions", "p1", submission([display("tile")]));
    db.advance(run, true);

    const { players } = db.state(run);
    assert.deepEqual(players.p0!.displayedGoods, ["wood", "panel", "brick", "mosaic"]);
    assert.deepEqual(players.p0!.inventory, { reeds: 1, panel: 1, tile: 1 });
    assert.equal(players.p0!.status, 9);
    assert.equal(players.p0!.cash, 9100);
    assert.deepEqual(players.p1!.displayedGoods, ["wood", "tile"]);
    const dossier = createSnapshot(db, run, "p0").dossier;
    assert.ok(dossier.actionReport.some(event => event.data.reason === "Lifetime display limit reached for order 2"));
  } finally {
    db.close();
  }
});

test("version 4 still requires full materials and charges a uniform tier wage", () => {
  const db = new Store(":memory:");
  try {
    db.init(run, 42, profiles, undefined, 4);
    assert.match(createSnapshot(db, run, "p0").rules, /Each tier pays a uniform wage/);
    const state = db.state(run);
    state.goods = {
      wood: { id: "wood", name: "Wood", order: 1, tier: 1, inputs: [] },
      stone: { id: "stone", name: "Stone", order: 1, tier: 1, inputs: [] },
      panel: { id: "panel", name: "Panel", order: 2, tier: 2, inputs: ["wood", "stone"] },
      prism: { id: "prism", name: "Prism", order: 3, tier: 3, inputs: ["wood", "panel"] },
    };
    state.players.p0!.inventory = { wood: 2, stone: 1, panel: 1 };
    state.players.p1!.inventory = { wood: 24, stone: 24 };
    const bid = (factory: string, player: string, good: "panel" | "prism", quantity: number, price: number): SavedAction => {
      state.factories[factory] = { id: factory, owner: player, good, created: 1 };
      return { player, index: 0, action: { type: "labor_bid", factory_id: factory, tier: state.goods[good]!.tier, quantity, max_bid: price } };
    };
    const orders = [
      bid("upper-tier", "p0", "prism", 1, 1),
      bid("insufficient-stock", "p0", "panel", 2, 4),
      bid("backed", "p0", "panel", 1, 3),
      bid("double-booked", "p0", "panel", 1, 2.5),
      bid("other-seller", "p1", "panel", 24, 2),
    ];
    const events: Pick<Event, "kind" | "data">[] = [];
    resolveMarket(state, orders, "fixture", (kind, _audience, data) => events.push({ kind, data }), 4);
    assert.deepEqual(events.filter(event => event.kind === "warning").map(event => event.data.factory),
      ["insufficient-stock", "double-booked"]);
    assert.deepEqual(events.filter(event => event.kind === "labor_fill").map(event => event.data.wage), [80, 40, 40]);
    assert.equal(state.players.p0!.cash, 9880);
    assert.equal(state.players.p1!.cash, 9040);
    assert.deepEqual(state.players.p0!.inventory, { prism: 1, panel: 1 });
    assert.deepEqual(state.players.p1!.inventory, { panel: 24 });
  } finally {
    db.close();
  }
});

test("labor bids pay their own wage and fill in tier and price order up to materials, cash, and labor", () => {
  const db = new Store(":memory:");
  try {
    db.init(run, 42, profiles);
    const state = db.state(run);
    state.goods = {
      wood: { id: "wood", name: "Wood", order: 1, tier: 1, inputs: [] },
      stone: { id: "stone", name: "Stone", order: 1, tier: 1, inputs: [] },
      panel: { id: "panel", name: "Panel", order: 2, tier: 2, inputs: ["wood", "stone"] },
      prism: { id: "prism", name: "Prism", order: 3, tier: 3, inputs: ["wood", "panel"] },
    };
    state.players.p0!.inventory = { wood: 2, stone: 3, panel: 1 };
    state.players.p1!.inventory = { wood: 5, stone: 5 };
    state.players.p1!.cash = 450;
    state.players.p2!.inventory = { wood: 25, stone: 25 };
    state.players.p3!.inventory = { wood: 1, stone: 1 };
    const bid = (factory: string, player: string, good: "panel" | "prism", quantity: number, price: number): SavedAction => {
      state.factories[factory] = { id: factory, owner: player, good, created: 1 };
      return { player, index: 0, action: { type: "labor_bid", factory_id: factory, tier: state.goods[good]!.tier, quantity, max_bid: price } };
    };
    const orders = [
      bid("materials-limit", "p0", "panel", 3, 2),
      bid("same-input", "p0", "panel", 1, 2),
      bid("higher-tier", "p0", "prism", 1, 1),
      bid("labor-limit", "p2", "panel", 25, 1),
      bid("last-tie", "p3", "panel", 1, 1),
      bid("cash-limit", "p1", "panel", 4, 1.8),
    ];
    const events: Pick<Event, "kind" | "data">[] = [];
    resolveMarket(state, orders, "fixture", (kind, _audience, data) => events.push({ kind, data }), 5);
    assert.deepEqual(events.filter(event => event.kind === "labor_fill").map(event => event.data), [
      { factory: "higher-tier", quantity: 1, wage: 100 },
      { factory: "materials-limit", quantity: 1, wage: 200 },
      { factory: "cash-limit", quantity: 2, wage: 180 },
      { factory: "labor-limit", quantity: 22, wage: 100 },
    ]);
    assert.deepEqual(events.filter(event => event.kind === "labor_shortfall").map(event => event.data), [
      { factory: "materials-limit", requested: 3, filled: 1 },
      { factory: "same-input", requested: 1, filled: 0 },
      { factory: "cash-limit", requested: 4, filled: 2 },
      { factory: "labor-limit", requested: 25, filled: 22 },
      { factory: "last-tie", requested: 1, filled: 0 },
    ]);
    assert.equal(state.players.p0!.cash, 9700);
    assert.equal(state.players.p1!.cash, 90);
    assert.equal(state.players.p3!.cash, 10000);
    assert.deepEqual(state.players.p0!.inventory, { stone: 2, prism: 1, panel: 1 });
    assert.deepEqual(state.players.p1!.inventory, { wood: 3, stone: 3, panel: 2 });
    const market = events.find(event => event.kind === "market")!.data;
    assert.equal(market.hired, 26);
    assert.equal(market.labor, 2860);
    assert.equal(market.budget, 12860);
  } finally {
    db.close();
  }
});

test("saved version 2 runs keep their population rules on advance and replay", () => {
  const db = new Store(":memory:");
  try {
    db.init(run, 42, profiles, undefined, 2);
    const snapshot = createSnapshot(db, run, "p0");
    assert.deepEqual(snapshot.dossier.state.populationPolicy, { minimum: 0, decayStartDay: 5 });
    assert.match(snapshot.rules, /This saved run begins unemployment decay on day 5 with a population floor of 0/);
    assert.match(snapshot.dossier.factoryLaborGuidance, /Submit the output good ID and spend one finished unit/);
    assert.match(snapshot.dossier.factoryLaborGuidance, /The tier pays one wage/);
    assert.match(snapshot.dossier.populationGuidance, /Starting on day 5/);
    assert.doesNotMatch(snapshot.dossier.populationGuidance, /Citizen Market sales add/);
    for (let day = 1; day <= 4; day++) assert.equal(db.advance(run, true).population, 100);
    assert.equal(db.advance(run, true).population, 91);
    assert.equal(db.verifyReplay(run).matched, true);
  } finally {
    db.close();
  }
});

test("saved multi-field profiles resume and replay as one private description", () => {
  const db = new Store(":memory:");
  try {
    const legacy = profiles.map(({ id, name }) => ({
      id, name, principle: "Jobs", ambition: "Build", reluctance: "Avoid waste", allies: "Suppliers", pastime: "Chess",
    }));
    assert.throws(() => db.init(run, 42, legacy));
    db.init(run, 42, profiles);
    const state = db.state(run);
    const players = Object.fromEntries(legacy.map(profile => [profile.id, { ...state.players[profile.id], profile }]));
    db.db.prepare("UPDATE republic_runs SET state = ? WHERE id = ?").run(JSON.stringify({ ...state, players }), run);
    db.db.prepare("UPDATE republic_operator_inputs SET value = ? WHERE run = ? AND kind = 'init'")
      .run(JSON.stringify({ seed: 42, profiles: legacy }), run);

    const before = createSnapshot(db, run, "p0");
    assert.equal(before.dossier.profile,
      "Public principle. Jobs\nPrivate ambition. Build\nReluctance. Avoid waste\nNeed for allies. Suppliers\nPastime. Chess");
    assert.ok(before.dossier.state.players.every(player => !("profile" in player)));
    assert.equal(db.verifyReplay(run).matched, true);
    db.submit(run, 1, "actions", "p0", submission());
    db.advance(run, true);
    const saved = db.db.prepare("SELECT state FROM republic_runs WHERE id = ?").get(run);
    assert.deepEqual(JSON.parse(String(saved?.state)).players.p0.profile,
      { id: "p0", name: "Player 0", profile: before.dossier.profile });
    assert.equal(db.verifyReplay(run).matched, true);
  } finally {
    db.close();
  }
});

test("collect prints Codex reasoning summaries and tool audits for successful and failed turns", () => {
  const dir = mkdtempSync(join(tmpdir(), "republic-collector-"));
  const executable = join(dir, "mock-codex");
  const path = join(dir, "audit.sqlite");
  const db = new Store(path);
  try {
    writeFileSync(executable, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const args = process.argv.slice(2);
const env = (key) => JSON.parse(args.find(arg => arg.startsWith('mcp_servers.agent_republic.env.' + key + '=')).split('=').slice(1).join('='));
assert.equal(args[args.indexOf('--model') + 1], 'gpt-6-luna');
const player = env('AGENT_REPUBLIC_PLAYER');
const snapshot = JSON.parse(fs.readFileSync(env('AGENT_REPUBLIC_SNAPSHOT'), 'utf8'));
assert.equal(snapshot.player, player);
assert.equal(typeof snapshot.dossier.profile, 'string');
assert.equal(Object.hasOwn(snapshot, 'recipeKey'), false);
assert.equal(process.env.AGENT_REPUBLIC_DB, undefined);
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => prompt += chunk);
process.stdin.on('end', () => {
  assert.deepEqual(JSON.parse(prompt.slice(prompt.indexOf(String.fromCharCode(10, 10) + '{') + 2)), snapshot.dossier);
  assert.equal(args.includes('resume'), false);
  fs.writeFileSync(require('node:path').join(process.env.HOME, 'capture-' + player), JSON.stringify({
    prompt, cwd: args[args.indexOf('--cd') + 1], codexHome: process.env.CODEX_HOME,
  }));
  const write = value => console.log(JSON.stringify(value));
  write({type:'thread.started',thread_id:'audit-thread'});
  write({type:'item.started',item:{id:'thought',type:'reasoning',text:'Considering'}});
  write({type:'item.completed',item:{id:'thought',type:'reasoning',text:'Compare the market and make a plan.'}});
  if (player === 'p1') {
    write({type:'item.started',item:{id:'interrupted',type:'mcp_tool_call',server:'agent_republic',tool:'list_history',status:'in_progress',arguments:{limit:2}}});
    write({type:'turn.failed',error:{message:'Fixture interrupted the turn'}});
    return;
  }
  write({type:'item.started',item:{id:'dossier',type:'mcp_tool_call',server:'agent_republic',tool:'get_dossier',status:'in_progress',arguments:{}}});
  write({type:'item.completed',item:{id:'dossier',type:'mcp_tool_call',server:'agent_republic',tool:'get_dossier',status:'completed',arguments:{}}});
  write({type:'item.completed',item:{id:'command',type:'command_execution',command:'fixture command',status:'failed',exit_code:1,aggregated_output:'unprinted tool result'}});
  write({type:'item.completed',item:{id:'answer',type:'agent_message',text:JSON.stringify({actions:[],journal:'Plan for tomorrow'})}});
  write({type:'turn.completed',usage:{input_tokens:1,output_tokens:1,cached_input_tokens:0}});
});


`, { mode: 0o700 });
    db.init(run, 42, profiles);
    const cli = fileURLToPath(new URL("../games/agent-republic/src/cli.js", import.meta.url));
    const collect = (player: string) => spawnSync(process.execPath, [cli, "collect", "--db", path, "--run", run, "--player", player], {
      encoding: "utf8", env: { ...process.env, HOME: dir, AGENT_REPUBLIC_CODEX_BIN: executable },
    });
    const success = collect("p0");
    assert.equal(success.status, 0, success.stderr || success.stdout);
    const { receipts: [receipt], day, phase } = JSON.parse(success.stdout);
    assert.equal(day, 1);
    assert.equal(phase, "actions");
    assert.equal(receipt.valid, true);
    assert.equal(receipt.audit.threadId, "audit-thread");
    assert.deepEqual(receipt.audit.reasoningSummaries, [{ id: "thought", text: "Compare the market and make a plan." }]);
    assert.deepEqual(receipt.audit.toolCalls, [
      { id: "dossier", type: "mcp_tool_call", server: "agent_republic", tool: "get_dossier", arguments: {}, status: "completed", expected: true },
      { id: "command", type: "command_execution", command: "fixture command", status: "failed", exitCode: 1, expected: false },
    ]);
    const failed = collect("p1");
    assert.equal(failed.status, 1);
    const { receipts: [failure] } = JSON.parse(failed.stdout);
    assert.equal(failure.error, "Fixture interrupted the turn");
    assert.equal(failure.audit.toolCalls[0].status, "in_progress");
    assert.deepEqual(failure.audit.toolCalls[0].arguments, { limit: 2 });
    assert.equal(failure.audit.reasoningSummaries.length, 1);
    const captures = ["p0", "p1"].map(player => JSON.parse(readFileSync(join(dir, `capture-${player}`), "utf8")));
    const [first, second] = captures;
    assert.equal(first.cwd, join(dir, ".agent-republic", "collector-work"));
    assert.equal(second.cwd, first.cwd);
    assert.notEqual(first.codexHome, second.codexHome);
    assert.equal(first.prompt.split('  "profile":')[0], second.prompt.split('  "profile":')[0]);
    assert.ok(first.prompt.indexOf('"governmentGuidance"') < first.prompt.indexOf('"profile"'));
    assert.ok(first.prompt.indexOf('"profile"') < first.prompt.indexOf('"identity"'));
    const records = db.inspectSubmissions(run, 1, "actions");
    assert.equal(records.length, 1);
    assert.equal(records[0]?.source, "codex:gpt-6-luna");
    assert.equal(records[0]?.raw, submission([], "Plan for tomorrow"));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("batch collection starts every player concurrently and records independent failures", () => {
  const dir = mkdtempSync(join(tmpdir(), "republic-parallel-"));
  const executable = join(dir, "mock-codex");
  const path = join(dir, "run.sqlite");
  const db = new Store(path);
  try {
    writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
const player = JSON.parse(args.find(arg => arg.startsWith('mcp_servers.agent_republic.env.AGENT_REPUBLIC_PLAYER=')).split('=').slice(1).join('='));
process.stdin.resume();
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(dir, 'started-' + player), '');
  const deadline = Date.now() + 10000;
  const timer = setInterval(() => {
    if (fs.readdirSync(dir).filter(name => name.startsWith('started-')).length < 10) {
      if (Date.now() > deadline) { clearInterval(timer); process.exit(2); }
      return;
    }
    clearInterval(timer);
    const write = value => console.log(JSON.stringify(value));
    write({type:'thread.started',thread_id:player});
    if (player === 'p0') { write({type:'turn.failed',error:{message:'Fixture failure'}}); return; }
    write({type:'item.completed',item:{id:'answer',type:'agent_message',text:JSON.stringify({actions:[],journal:'Ready'})}});
    write({type:'turn.completed',usage:{input_tokens:1,output_tokens:1,cached_input_tokens:0}});
  }, 20);
});
`, { mode: 0o700 });
    db.init(run, 42, profiles);
    const outstanding = db.status(run).outstanding;
    const cli = fileURLToPath(new URL("../games/agent-republic/src/cli.js", import.meta.url));
    const result = spawnSync(process.execPath, [cli, "collect", "--db", path, "--run", run], {
      encoding: "utf8", env: { ...process.env, HOME: dir, AGENT_REPUBLIC_CODEX_BIN: executable }, timeout: 15000,
    });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    const { receipts } = JSON.parse(result.stdout);
    assert.deepEqual(receipts.map((receipt: { player: string }) => receipt.player), outstanding);
    assert.equal(receipts.find((receipt: { player: string }) => receipt.player === "p0").error, "Fixture failure");
    assert.equal(receipts.filter((receipt: { valid?: boolean }) => receipt.valid).length, 9);
    assert.deepEqual(receipts.find((receipt: { player: string }) => receipt.player === "p1").audit.toolCalls, []);
    assert.deepEqual(db.status(run).outstanding, ["p0"]);
    assert.equal(db.inspectSubmissions(run, 1, "actions").length, 9);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("player dossier and MCP history show monetary records in dollars", async () => {
  const dir = mkdtempSync(join(tmpdir(), "republic-money-"));
  const db = new Store(":memory:");
  let client: Client | undefined;
  try {
    db.init(run, 42, profiles, undefined, 8);
    const insert = db.db.prepare("INSERT INTO republic_events(run, value) VALUES (?, ?)");
    const add = (kind: string, data: object, audience: Event["audience"] = ["p0"]) =>
      insert.run(run, JSON.stringify({ kind, day: 0, audience, data }));
    const accepted = (factory_id: string, tier: number, max_bid: number, owner: string) =>
      add("action_accepted", { action: { type: "labor_bid", factory_id, tier, max_bid, quantity: 9 } }, [owner]);
    accepted("first", 1, 0.2, "p0");
    accepted("second", 1, 0.2, "p1");
    accepted("third", 1, 0.75, "p2");
    accepted("fourth", 2, 0.75, "p3");
    accepted("unfilled", 3, 0.9, "p4");
    add("labor_fill", { factory: "first", wage: 20, quantity: 2 });
    add("labor_fill", { factory: "second", wage: 20, quantity: 3 }, ["p1"]);
    add("labor_fill", { factory: "third", wage: 75, quantity: 1 }, ["p2"]);
    add("labor_fill", { factory: "fourth", wage: 75, quantity: 4 }, ["p3"]);
    add("market_payout", { gross: 1268, tax: 25 });
    add("market", { budget: 6343, labor: 40, rate: 6.343, hired: 2, sales: [
      { player: "p0", good: "wood", name: "Wood", order: 1, quantity: 2 },
      { player: "p0", good: "panel", name: "Panel", order: 2, quantity: 1 },
      { player: "p1", good: "brick", name: "Brick", order: 2, quantity: 1 },
    ] }, "public");
    add("transfer", { from: "p0", to: "p1", amount: 150 });
    add("treasury_summary", { outflow: 250, houses: 1 });
    add("treasury_transfer", { amount: 375 });
    add("payment_order", { amount: 450 });
    add("payment_enforced", { amount: 300 });
    add("treasury_audit", { transfers: [{ amount: 225, day: 1 }] });
    add("subpoena_result", { result: [{ amount: 625 }, { good: "wood", quantity: 2 }] });
    add("action_accepted", { action: { type: "transfer", amount: 1.5 } });
    add("tax_rate", { rate: 0.1 });
    const snapshot = createSnapshot(db, run, "p0");
    const record = (kind: string) => snapshot.records.find(item => item.kind === kind)!.data;
    assert.equal(record("labor_fill").wage, 0.2);
    assert.deepEqual(record("market_payout"), { gross: 12.68, tax: 0.25 });
    const publicMarket = { orders: [{ order: 1, quantity: 2, unitPrice: 6.34 }, { order: 2, quantity: 2, unitPrice: 25.37 }] };
    const publicLabor = { prices: [
      { tier: 2, wage: 0.75, quantity: 4 },
      { tier: 1, wage: 0.75, quantity: 1 },
      { tier: 1, wage: 0.2, quantity: 5 },
    ] };
    assert.deepEqual(snapshot.dossier.laborReport, publicLabor);
    assert.deepEqual(createSnapshot(db, run, "p9").dossier.laborReport, publicLabor);
    assert.ok(!createSnapshot(db, run, "p9").records.some(event => event.kind === "labor_fill"));
    assert.deepEqual(record("market"), publicMarket);
    assert.equal(record("transfer").amount, 1.5);
    assert.equal(record("treasury_summary").outflow, 2.5);
    assert.equal(record("treasury_transfer").amount, 3.75);
    assert.equal(record("payment_order").amount, 4.5);
    assert.equal(record("payment_enforced").amount, 3);
    assert.deepEqual(record("treasury_audit").transfers, [{ amount: 2.25, day: 1 }]);
    assert.deepEqual(record("subpoena_result").result, [{ amount: 6.25 }, { good: "wood", quantity: 2 }]);
    assert.ok(snapshot.records.some(event => event.kind === "action_accepted" &&
      JSON.stringify(event.data.action) === JSON.stringify({ type: "transfer", amount: 1.5 })));
    assert.equal(record("tax_rate").rate, 0.1);
    assert.equal(snapshot.dossier.actionReport.find(item => item.kind === "labor_fill")?.data.wage, 0.2);
    assert.equal(db.events(run).find(item => item.kind === "labor_fill")?.data.wage, 20);
    const file = join(dir, "snapshot.json");
    writeFileSync(file, JSON.stringify(snapshot));
    client = new Client({ name: "money-test", version: "1" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [fileURLToPath(new URL("../games/agent-republic/src/mcp.js", import.meta.url))],
      env: { AGENT_REPUBLIC_PLAYER: "p0", AGENT_REPUBLIC_SNAPSHOT: file },
    }));
    const read = async (name: string, args: Record<string, unknown>) => {
      const result = await client!.callTool({ name, arguments: args });
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    };
    assert.equal((await read("get_dossier", {})).actionReport.find((x: { kind: string }) => x.kind === "labor_fill").data.wage, 0.2);
    const wageId = snapshot.records.find(item => item.kind === "labor_fill")!.id;
    assert.equal((await read("get_record", { id: wageId })).data.wage, 0.2);
    const marketId = snapshot.records.find(item => item.kind === "market")!.id;
    assert.deepEqual((await read("get_record", { id: marketId })).data, publicMarket);
    assert.deepEqual((await read("list_history", { filters: { kind: "market" } })).records[0].data, publicMarket);
    assert.deepEqual((await read("list_history", { filters: { kind: "labor_market" } })).records[0].data, publicLabor);
    assert.equal((await read("list_history", { filters: { kind: "treasury_audit" } })).records[0].data.transfers[0].amount, 2.25);
  } finally {
    await client?.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("turn snapshots protect player history and the stdio MCP rejects another player's cursor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "republic-test-"));
  const db = new Store(":memory:");
  const clients: Client[] = [];
  try {
    db.init(run, 42, profiles);
    db.submit(run, 1, "actions", "p0", submission([{ type: "dm", to: "p1", text: "a".repeat(501) }], "secret journal"));
    assert.equal(createSnapshot(db, run, "p0").dossier.previousJournal, "");
    db.advance(run, true);
    const snapshotA = createSnapshot(db, run, "p0");
    const snapshotB = createSnapshot(db, run, "p1");
    const snapshotC = createSnapshot(db, run, "p2");
    assert.equal(snapshotA.dossier.objective, snapshotB.dossier.objective);
    assert.match(snapshotA.dossier.objective, /An ally is someone you choose to trust/);
    assert.match(snapshotA.dossier.objective, /Some players are actively trying to bankrupt others/);
    assert.equal(snapshotA.dossier.journalPrompt, snapshotB.dossier.journalPrompt);
    assert.match(snapshotA.dossier.journalPrompt, /Accomplishments.*What did you do that you're proudest of/);
    assert.match(snapshotA.dossier.journalPrompt, /separate what you observed from what you suspect/);
    assert.match(snapshotA.dossier.journalPrompt, /Leverage, when there’s a real opening/);
    assert.equal(snapshotA.dossier.baseGoodsGuidance, snapshotB.dossier.baseGoodsGuidance);
    assert.match(snapshotA.dossier.baseGoodsGuidance, /Copper Ore, Gold Ore, Hides, Raw Meat, Fish, and Grain/);
    assert.match(snapshotA.dossier.baseGoodsGuidance, /invent other raw materials/);
    assert.equal(snapshotA.dossier.citizenMarketGuidance, snapshotB.dossier.citizenMarketGuidance);
    assert.match(snapshotA.dossier.citizenMarketGuidance, /order³/);
    assert.match(snapshotA.dossier.citizenMarketGuidance, /\$10 and \$80/);
    assert.deepEqual(snapshotA.dossier.state.goods, []);
    assert.equal(snapshotB.dossier.inbox[0]?.data.text, "a".repeat(495) + "[...]");
    const journal = snapshotA.records.find(record => record.kind === "journal");
    assert.ok(journal);
    assert.ok(!snapshotB.records.some(record => record.id === journal.id));
    assert.equal(snapshotC.dossier.inbox.length, 0);
    for (const snapshot of [snapshotA, snapshotB]) {
      const file = join(dir, snapshot.player + ".json");
      writeFileSync(file, JSON.stringify(snapshot));
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL("../games/agent-republic/src/mcp.js", import.meta.url))],
        env: { AGENT_REPUBLIC_PLAYER: snapshot.player, AGENT_REPUBLIC_SNAPSHOT: file },
      });
      const client = new Client({ name: "republic-test", version: "1" });
      clients.push(client);
      await client.connect(transport);
    }
    const first = await clients[0]!.callTool({ name: "list_history", arguments: { limit: 1 } });
    const payload = (first.content as { text: string }[])[0]!.text;
    const nextCursor = (JSON.parse(payload) as { nextCursor: string | null }).nextCursor;
    assert.ok(nextCursor);
    assert.equal((await clients[1]!.callTool({ name: "list_history", arguments: { limit: 1, cursor: nextCursor } })).isError, true);
    assert.equal((await clients[1]!.callTool({ name: "get_record", arguments: { id: journal.id } })).isError, true);
    assert.equal((await clients[0]!.listTools()).tools.some(tool => tool.name === "get_dossier"), true);
    const dossier = await clients[0]!.callTool({ name: "get_dossier", arguments: {} });
    const dossierText = (dossier.content as { text: string }[])[0]!.text;
    assert.equal(JSON.parse(dossierText).citizenMarketGuidance, snapshotA.dossier.citizenMarketGuidance);
  } finally {
    await Promise.all(clients.map(client => client.close()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("operator injections use the current inbox and public event feed and replay with the run", () => {
  const dir = mkdtempSync(join(tmpdir(), "republic-inject-"));
  const path = join(dir, "run.sqlite");
  const db = new Store(path);
  try {
    db.init(run, 42, profiles);
    db.submit(run, 1, "actions", "p1", submission([{ type: "dm", to: "p0", text: "Yesterday's note" }]));
    db.advance(run, true);
    const cli = fileURLToPath(new URL("../games/agent-republic/src/cli.js", import.meta.url));
    const inject = (kind: string, content: string, ...options: string[]) => spawnSync(process.execPath,
      [cli, kind, "--db", path, "--run", run, "--file", "-", ...options], { input: content, encoding: "utf8" });
    const dm = inject("inject-dm", "x".repeat(501), "--player", "p0");
    assert.equal(dm.status, 0, dm.stderr);
    assert.deepEqual(JSON.parse(dm.stdout), { run, day: 2, kind: "dm", recipient: "p0", truncated: true });
    const broadcast = inject("inject-broadcast", "Market day announcement");
    assert.equal(broadcast.status, 0, broadcast.stderr);
    assert.equal(inject("inject-dm", "Missing recipient").status, 1);
    assert.equal(inject("inject-broadcast", "Private note", "--player", "p0").status, 1);
    const recipient = createSnapshot(db, run, "p0");
    const observer = createSnapshot(db, run, "p2");
    assert.deepEqual(recipient.dossier.inbox.map(event => event.data), [
      { from: "p1", to: "p0", text: "Yesterday's note" },
      { from: null, to: "p0", text: "x".repeat(495) + "[...]" },
    ]);
    assert.ok(!observer.records.some(event => event.kind === "dm"));
    for (const player of [recipient, observer]) {
      assert.deepEqual(player.dossier.recent.find(event => event.kind === "broadcast")?.data,
        { player: null, text: "Market day announcement" });
    }
    assert.equal(db.state(run).players.p0!.cash, 10000);
    db.submit(run, 2, "actions", "p0", submission());
    assert.equal(inject("inject-broadcast", "Too late").status, 1);
    db.advance(run, true);
    assert.deepEqual(createSnapshot(db, run, "p0").dossier.inbox, []);
    assert.ok(db.verifyReplay(run).matched);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one daily batch carries the first ballot and actions, and bankruptcy still pauses the same day", () => {
  const dir = mkdtempSync(join(tmpdir(), "republic-test-"));
  const path = join(dir, "test.sqlite");
  let db = new Store(path);
  try {
    db.init(run, 42, profiles);
    assert.equal(createSnapshot(db, run, "p0").actionHelp.vote, undefined);
    db.submit(run, 1, "actions", "p0", submission([{ type: "build_factory", name: "Wood" }]));
    db.advance(run, true);
    const good = Object.values(db.state(run).goods)[0]!;
    db.advance(run, true);
    const factory = Object.values(db.state(run).factories)[0]!;
    db.submit(run, 3, "actions", "p0", submission([
      { type: "labor_bid", factory_id: factory.id, tier: 1, quantity: 2, max_bid: 1 },
      { type: "sell", good: good.id, quantity: 2 },
    ]));
    db.advance(run, true);
    assert.equal(db.state(run).players.p0?.cash, 19700);
    assert.equal(db.events(run).find(event => event.day === 3 && event.kind === "market")?.data.hired, 2);
    const observer = createSnapshot(db, run, "p1");
    assert.deepEqual(observer.dossier.laborReport, { prices: [{ tier: 1, wage: 1, quantity: 2 }] });
    assert.deepEqual(observer.records.find(event => event.kind === "labor_market" && event.day === 1)?.data, { prices: [] });
    assert.deepEqual(observer.records.find(event => event.kind === "market" && event.day === 3)?.data,
      { orders: [{ order: 1, quantity: 1, unitPrice: 102 }] });
    assert.deepEqual(observer.records.find(event => event.kind === "market" && event.day === 1)?.data, { orders: [] });
    assert.ok(!observer.records.some(event => event.kind === "market_payout"));
    db.advance(run, true);
    assert.deepEqual(db.status(run).electionOffices, ["president", "vp", "judge"]);
    assert.equal(db.status(run).phase, "actions");
    assert.deepEqual(db.status(run).offices, {});
    const electionSnapshot = createSnapshot(db, run, "p0");
    assert.ok(electionSnapshot.actionHelp.vote);
    assert.deepEqual(Object.keys(electionSnapshot.dossier).at(-1), "responseSchema");
    assert.ok(electionSnapshot.dossier.responseSchema.properties.actions.items.anyOf.includes(electionSnapshot.actionHelp.vote));
    assert.match(electionSnapshot.dossier.populationGuidance, /floor\(sum\(quantity sold × order\) \/ 8\)/);
    assert.deepEqual(electionSnapshot.dossier.factoryLaborGuidance, observer.dossier.factoryLaborGuidance);
    assert.throws(() => db.submit(run, 5, "election", "p0", "{}"), /actions phase/);
    const ballot = { type: "vote", votes: { president: "p0", vp: "p1", judge: "p2" } };
    for (const profile of profiles) {
      const actions: unknown[] = [ballot];
      if (profile.id === "p2") actions.push(
        { type: "file_case", defendants: ["p3"], claim: "Damages" },
        { type: "ruling", case_id: "case-2", description: "Premature ruling" },
      );
      if (profile.id === "p0") actions.push({ type: "vote", votes: { president: "p4" } });
      db.submit(run, 5, "actions", profile.id, submission(actions));
    }
    const morning = db.advance(run);
    assert.equal(morning.day, 6);
    assert.deepEqual(morning.offices, { president: "p0", vp: "p1", judge: "p2" });
    const result = db.events(run).find(event => event.kind === "election" && event.data.office === "president");
    assert.equal(result?.day, 6);
    assert.equal(result?.data.electionDay, 5);
    assert.equal((result?.data.votes as Record<string, number>).p0, 10);
    assert.ok(db.events(run).some(event => event.kind === "action_error" && event.data.action === "vote"));
    assert.ok(db.events(run).some(event => event.kind === "action_error" && event.data.reason === "Only the sitting judge can take this action"));
    const caseId = Object.keys(db.state(run).cases)[0]!;
    db.submit(run, 6, "actions", "p2", submission([
      { type: "payment_order", case_id: caseId, payer: "p3", recipient: "treasury", amount: 200 },
    ]));
    for (let day = 6; day <= 11; day++) db.advance(run, true);
    assert.equal(db.status(run).replacement, "p3");
    assert.equal(db.state(run).treasury, 10000);
    db.close();
    db = new Store(path);
    assert.throws(() => db.advance(run), /Replacement required/);
    db.replace(run, "p3", { ...profiles[3], id: "replacement" });
    db.advance(run);
    assert.equal(db.status(run).day, 12);
    assert.equal(db.state(run).treasury, 10000);
    assert.equal(db.state(run).players.p3?.active, false);
    assert.equal(db.state(run).players.replacement?.profile.profile, profiles[3]?.profile);
    assert.ok(db.status(run).outstanding.includes("replacement"));
    assert.equal(db.verifyReplay(run).matched, true);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("incumbents exercise powers on election day and special-election winners also start the next morning", () => {
  const db = new Store(":memory:");
  try {
    db.init(run, 42, profiles);
    const state: State = db.state(run);
    state.day = 25;
    state.election = ["president", "vp", "judge"];
    state.offices = { president: "p0", vp: "p1", judge: "p2" };
    state.treasury = 4000;
    db.db.prepare("UPDATE republic_runs SET state = ? WHERE id = ?").run(JSON.stringify(state), run);
    const vote = { type: "vote", votes: { president: "p3", vp: "p1", judge: "p2" } };
    db.submit(run, 25, "actions", "p0", submission([vote, { type: "build_housing", quantity: 1 }]));
    db.submit(run, 25, "actions", "p3", submission([vote, { type: "build_housing", quantity: 1 }]));
    const next = db.advance(run, true);
    assert.equal(next.day, 26);
    assert.equal(next.treasuryCents, 2000);
    assert.deepEqual(next.offices, { president: "p3", vp: "p1", judge: "p2" });
    assert.ok(db.events(run).some(event => event.kind === "action_error" && event.data.reason === "Only the sitting president can take this action"));

    db.submit(run, 26, "actions", "p3", submission([{ type: "resign" }]));
    const special = db.advance(run, true);
    assert.equal(special.day, 27);
    assert.deepEqual(special.electionOffices, ["president"]);
    assert.deepEqual(special.offices, { vp: "p1", judge: "p2" });
    const votesSchema = createSnapshot(db, run, "p4").actionHelp.vote?.properties?.["votes"];
    assert.ok(votesSchema && typeof votesSchema === "object");
    assert.deepEqual(Object.keys(votesSchema.properties ?? {}), ["president"]);
    db.submit(run, 27, "actions", "p4", submission([
      { type: "vote", votes: { president: "p4" } }, { type: "build_housing", quantity: 1 },
    ]));
    const filled = db.advance(run, true);
    assert.equal(filled.day, 28);
    assert.equal(filled.treasuryCents, 2000);
    assert.deepEqual(filled.offices, { president: "p4", vp: "p1", judge: "p2" });
    db.submit(run, 28, "actions", "p4", submission([{ type: "build_housing", quantity: 1 }]));
    assert.equal(db.advance(run, true).treasuryCents, 0);
  } finally {
    db.close();
  }
});
