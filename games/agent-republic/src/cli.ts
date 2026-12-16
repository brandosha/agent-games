#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { CollectionError, collectPlayer, firstTestModel } from "./collector.js";
import { createSnapshot } from "./dossier.js";
import { ensure } from "./economy.js";
import { Store } from "./store.js";

const usage = `Agent Republic operator CLI
  init --run ID --seed N --file founders.json
  status --run ID
  submit --run ID --day N --phase actions --player ID --file FILE
  advance --run ID [--close-action-collection]
  inject-dm --run ID --player ID --file FILE
  inject-broadcast --run ID --file FILE
  replace --run ID --eliminated ID --file profile.json
  snapshot --run ID --player ID
  collect --run ID [--player ID] [--model gpt-6-luna]
  inspect --run ID [--after N] [--limit N]
  submissions --run ID --day N --phase actions|election (legacy inspection only)
  verify-replay --run ID
  Set AGENT_REPUBLIC_DB or pass --db FILE. Use --file - for standard input.`;

const [command, ...args] = process.argv.slice(2);
const { values } = parseArgs({ args, options: {
  db: { type: "string" }, run: { type: "string" }, file: { type: "string" }, seed: { type: "string" },
  day: { type: "string" }, phase: { type: "string" }, player: { type: "string" }, eliminated: { type: "string" },
  model: { type: "string" }, after: { type: "string" }, limit: { type: "string" },
  "close-action-collection": { type: "boolean" }, help: { type: "boolean" },
} });
function req(name: keyof typeof values) {
  const value = values[name];
  ensure(typeof value === "string" && value.length > 0, `--${name} is required`);
  return value;
}
function integer(name: keyof typeof values, min: number, fallback?: number) {
  if (values[name] === undefined && fallback !== undefined) return fallback;
  const value = Number(req(name));
  ensure(Number.isSafeInteger(value) && value >= min, `Invalid --${name}`);
  return value;
}
function payload() {
  const path = req("file");
  return readFileSync(path === "-" ? 0 : path, "utf8");
}
async function execute(store: Store) {
  const run = req("run");
  switch (command) {
    case "init": return store.init(run, integer("seed", 0), JSON.parse(payload()), process.env.AGENT_REPUBLIC_RECIPE_KEY);
    case "status": return store.status(run);
    case "submit": return store.submit(run, integer("day", 1), req("phase"), req("player"), payload());
    case "advance": return store.advance(run, values["close-action-collection"]);
    case "inject-dm": return store.injectMessage(run, payload(), req("player"));
    case "inject-broadcast": {
      ensure(values.player === undefined, "Use inject-dm to send a message to one player");
      return store.injectMessage(run, payload());
    }
    case "replace": return store.replace(run, req("eliminated"), JSON.parse(payload()));
    case "snapshot": return createSnapshot(store, run, req("player"));
    case "inspect": return store.inspect(run, integer("after", 0, 0), Math.min(100, integer("limit", 1, 50)));
    case "verify-replay": return store.verifyReplay(run);
    case "submissions": {
      const phase = req("phase");
      ensure(phase === "actions" || phase === "election", "Invalid submission phase for inspection");
      return store.inspectSubmissions(run, integer("day", 1), phase);
    }
    case "collect": {
      const model = values.model ?? firstTestModel;
      const { day, phase, outstanding } = store.status(run);
      ensure(phase === "actions", "Run is not collecting submissions");
      const players = values.player ? [values.player] : outstanding;
      if (values.player) ensure(outstanding.includes(values.player), "Player does not have an outstanding turn");
      const receipts = await Promise.all(players.map(async player => {
        try {
          return { player, ...await collectPlayer(store, run, player, model) };
        } catch (error) {
          process.exitCode = 1;
          return { player, error: (error as Error).message,
            ...(error instanceof CollectionError ? { audit: error.audit } : {}) };
        }
      }));
      return { run, day, phase, model, receipts };
    }
    default: throw new Error(`Unknown command: ${command}`);
  }
}

if (!command || command === "--help" || values.help) {
  console.log(usage);
} else {
  let store: Store | undefined;
  try {
    store = new Store(values.db ?? process.env.AGENT_REPUBLIC_DB ?? "agent-republic.sqlite");
    console.log(JSON.stringify(await execute(store), null, 2));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  } finally {
    store?.close();
  }
}
