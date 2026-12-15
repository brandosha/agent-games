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
import { Store } from "../games/agent-republic/src/store.js";
import type { State } from "../games/agent-republic/src/model.js";

const profiles = Array.from({ length: 10 }, (_, n) => ({
  id: `p${n}`, name: `Player ${n}`, principle: "Jobs", ambition: "Build", reluctance: "Waste",
  allies: "Suppliers", pastime: "Chess",
}));
const run = "valley";
const submission = (actions: unknown[] = [], journal = "") => JSON.stringify({ actions, journal });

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
assert.equal(args[args.indexOf('--model') + 1], 'luna');
const player = env('AGENT_REPUBLIC_PLAYER');
const snapshot = JSON.parse(fs.readFileSync(env('AGENT_REPUBLIC_SNAPSHOT'), 'utf8'));
assert.equal(snapshot.player, player);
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
    assert.equal(records[0]?.source, "codex:luna");
    assert.equal(records[0]?.raw, submission([], "Plan for tomorrow"));
  } finally {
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
