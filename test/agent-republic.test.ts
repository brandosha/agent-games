import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createSnapshot } from "../games/agent-republic/src/dossier.js";
import { resolveMarket } from "../games/agent-republic/src/economy.js";
import { Store } from "../games/agent-republic/src/store.js";
import type { State } from "../games/agent-republic/src/model.js";

const profiles = Array.from({ length: 10 }, (_, n) => ({
  id: `p${n}`, name: `Player ${n}`, profile: "You want to create jobs, avoid waste, find suppliers, and play chess.",
}));
const run = "valley";
const submission = (actions: unknown[] = [], journal = "") => JSON.stringify({ actions, journal });

test("new runs apply day-one decay with a floor of 100 before adding housing", () => {
  const db = new Store(":memory:");
  try {
    assert.equal(db.init(run, 42, profiles).rulesVersion, 3);
    assert.deepEqual(createSnapshot(db, run, "p0").dossier.state.populationPolicy, { minimum: 100, decayStartDay: 1 });
    const aboveFloor = db.state(run);
    aboveFloor.population = 120;
    resolveMarket(aboveFloor, [], "fixture", () => {}, 3);
    assert.equal(aboveFloor.population, 109);

    const withHousing = db.state(run);
    withHousing.population = 108;
    withHousing.housing = 2;
    resolveMarket(withHousing, [], "fixture", () => {}, 3);
    assert.equal(withHousing.population, 104);
    assert.equal(db.advance(run, true).population, 100);
    assert.equal(db.verifyReplay(run).matched, true);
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
process.stdin.resume();
process.stdin.on('end', () => {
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
      encoding: "utf8", env: { ...process.env, AGENT_REPUBLIC_CODEX_BIN: executable },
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
    write({type:'item.completed',item:{id:'dossier',type:'mcp_tool_call',server:'agent_republic',tool:'get_dossier',status:'completed',arguments:{}}});
    write({type:'item.completed',item:{id:'answer',type:'agent_message',text:JSON.stringify({actions:[],journal:'Ready'})}});
    write({type:'turn.completed',usage:{input_tokens:1,output_tokens:1,cached_input_tokens:0}});
  }, 20);
});
`, { mode: 0o700 });
    db.init(run, 42, profiles);
    const outstanding = db.status(run).outstanding;
    const cli = fileURLToPath(new URL("../games/agent-republic/src/cli.js", import.meta.url));
    const result = spawnSync(process.execPath, [cli, "collect", "--db", path, "--run", run], {
      encoding: "utf8", env: { ...process.env, AGENT_REPUBLIC_CODEX_BIN: executable }, timeout: 15000,
    });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    const { receipts } = JSON.parse(result.stdout);
    assert.deepEqual(receipts.map((receipt: { player: string }) => receipt.player), outstanding);
    assert.equal(receipts.find((receipt: { player: string }) => receipt.player === "p0").error, "Fixture failure");
    assert.equal(receipts.filter((receipt: { valid?: boolean }) => receipt.valid).length, 9);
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
    db.init(run, 42, profiles);
    const insert = db.db.prepare("INSERT INTO republic_events(run, value) VALUES (?, ?)");
    const add = (kind: string, data: object) => insert.run(run, JSON.stringify({ kind, day: 0, audience: ["p0"], data }));
    add("labor_fill", { wage: 20, quantity: 2 });
    add("market_payout", { gross: 1268, tax: 25 });
    add("market", { budget: 6343, labor: 40, rate: 6.343, hired: 2, sales: [
      { player: "p0", good: "wood", name: "Wood", order: 1, quantity: 2 },
      { player: "p0", good: "panel", name: "Panel", order: 2, quantity: 1 },
      { player: "p1", good: "brick", name: "Brick", order: 2, quantity: 1 },
    ] });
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
    assert.deepEqual(record("market"), publicMarket);
    assert.equal(record("transfer").amount, 1.5);
    assert.equal(record("treasury_summary").outflow, 2.5);
    assert.equal(record("treasury_transfer").amount, 3.75);
    assert.equal(record("payment_order").amount, 4.5);
    assert.equal(record("payment_enforced").amount, 3);
    assert.deepEqual(record("treasury_audit").transfers, [{ amount: 2.25, day: 1 }]);
    assert.deepEqual(record("subpoena_result").result, [{ amount: 6.25 }, { good: "wood", quantity: 2 }]);
    assert.deepEqual(record("action_accepted").action, { type: "transfer", amount: 1.5 });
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
    assert.equal(snapshotA.dossier.baseGoodsGuidance, snapshotB.dossier.baseGoodsGuidance);
    assert.match(snapshotA.dossier.baseGoodsGuidance, /Wood, Stone, Water, Clay, or Reeds/);
    assert.match(snapshotA.dossier.baseGoodsGuidance, /invent other raw materials/);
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
  } finally {
    await Promise.all(clients.map(client => client.close()));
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
    db.submit(run, 1, "actions", "p0", submission([{ type: "manual_production", name: "Wood" }]));
    db.advance(run, true);
    const good = Object.values(db.state(run).goods)[0]!;
    db.submit(run, 2, "actions", "p0", submission([{ type: "build_factory", good: good.id }]));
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
    assert.deepEqual(observer.records.find(event => event.kind === "market" && event.day === 3)?.data,
      { orders: [{ order: 1, quantity: 2, unitPrice: 50.2 }] });
    assert.deepEqual(observer.records.find(event => event.kind === "market" && event.day === 1)?.data, { orders: [] });
    assert.ok(!observer.records.some(event => event.kind === "market_payout"));
    db.advance(run, true);
    assert.deepEqual(db.status(run).electionOffices, ["president", "vp", "judge"]);
    assert.equal(db.status(run).phase, "actions");
    assert.deepEqual(db.status(run).offices, {});
    assert.ok(createSnapshot(db, run, "p0").actionHelp.vote);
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
