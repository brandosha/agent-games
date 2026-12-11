import { GameEngine } from "./engine.js";
import { ConsoleMockClient, runGame, type ModelClient } from "./loop.js";
import { SqliteGameStore } from "./database.js";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadEnvFile } from "node:process";
import { GeminiClient, DEFAULT_GEMINI_MODEL } from "./gemini.js";
import { inspectPlayerState } from "./inspect.js";
import { ModelUsageSummary } from "./usage.js";

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    db: { type: "string" }, resume: { type: "string" }, help: { type: "boolean", short: "h" },
    mock: { type: "boolean" }, model: { type: "string" }, "max-ticks": { type: "string" },
    player: { type: "string" },
    "foreign-message": { type: "string" },
  } });
  if (values.help) {
    console.log(`Usage: npm start -- [--db PATH | --resume PATH] [--mock] [--model NAME] [--max-ticks N] [--foreign-message TEXT]
       npm start -- state --player ID [--db PATH]

  --db PATH      Create or continue a game (default: data/game.sqlite).
  --resume PATH  Resume an existing game; fail if no saved game exists.
  --mock         Print the first pending prompt and exit without an API call.
  --model NAME   Gemini model (GEMINI_MODEL or ${DEFAULT_GEMINI_MODEL}).
  --max-ticks N  Run through absolute tick N (inclusive) (default: until game over).
  --foreign-message TEXT  Inject a public Foreign Message when using --resume.
  --help, -h     Show this help.

State inspection:
  state         Show the selected player's filtered state as JSON, without advancing the game.
  --player ID   Player ID to inspect (for example: alex). No API key is required.

Gemini is the default client. Set GEMINI_API_KEY in your environment or .env file.
All game progress is saved to SQLite.`);
    return;
  }
  if (values.db !== undefined && values.resume !== undefined) throw new Error("Use either --db or --resume, not both");
  if (positionals.length > 1 || (positionals.length === 1 && positionals[0] !== "state")) throw new Error("Unknown command; use --help for usage");
  if (positionals[0] === "state") {
    if (!values.player?.trim()) throw new Error("State inspection requires --player ID");
    if (values.mock || values.model !== undefined || values["max-ticks"] !== undefined || values["foreign-message"] !== undefined) throw new Error("The state command accepts only --player, --db, or --resume");
    const selected = values.resume ?? values.db ?? "data/game.sqlite";
    if (!selected.trim()) throw new Error("Database path must not be empty");
    const path = resolve(selected);
    if (!existsSync(path)) throw new Error(`Cannot inspect: database does not exist: ${path}`);
    const store = new SqliteGameStore(path, { readOnly: true });
    try {
      const saved = store.load();
      if (!saved) throw new Error(`Cannot inspect: database has no saved game: ${path}`);
      console.log(JSON.stringify(inspectPlayerState(saved, values.player.trim()), null, 2));
    } finally { store.close(); }
    return;
  }
  if (values.player !== undefined) throw new Error("--player is only available with the state command");
  const foreignMessage = values["foreign-message"];
  if (foreignMessage !== undefined) {
    if (values.resume === undefined) throw new Error("--foreign-message requires --resume PATH");
    if (!foreignMessage.trim()) throw new Error("--foreign-message must not be empty");
  }
  const maxTicks = values["max-ticks"] === undefined ? Infinity : Number(values["max-ticks"]);
  if (values["max-ticks"] !== undefined && (!/^\d+$/.test(values["max-ticks"]) || !Number.isSafeInteger(maxTicks) || maxTicks < 1)) {
    throw new Error("--max-ticks must be a positive integer");
  }
  if (values.model !== undefined && !values.model.trim()) throw new Error("--model must not be empty");
  if (!values.mock && existsSync(".env")) loadEnvFile();
  const gemini = values.mock ? null : new GeminiClient(values.model === undefined ? {} : { model: values.model });
  const client: ModelClient = gemini ? { promptOptions: gemini.promptOptions, async generate(prompt, context) {
    console.error(`Querying ${context.agentId}: tick ${context.tick}`);
    return gemini.generate(prompt, context);
  }, async summarize(prompt, context) {
    console.error(`Summarizing ${context.agentId}: through tick ${context.tick}`);
    return gemini.summarize(prompt, context);
  } } : new ConsoleMockClient();
  const selected = values.resume ?? values.db ?? "data/game.sqlite";
  if (!selected.trim()) throw new Error("Database path must not be empty");
  const path = resolve(selected);
  if (values.resume !== undefined && !existsSync(path)) throw new Error(`Cannot resume: database does not exist: ${path}`);
  if (values.resume === undefined) mkdirSync(dirname(path), { recursive: true });
  const store = new SqliteGameStore(path);
  const usageSummary = new ModelUsageSummary();
  try {
    const saved = store.load();
    if (values.resume !== undefined && !saved) throw new Error(`Cannot resume: database has no saved game: ${path}`);
    const engine = saved ? GameEngine.fromSnapshot(saved.engine) : new GameEngine();
    if (foreignMessage !== undefined) {
      const tick = engine.injectForeignMessage(foreignMessage, {
        deferToNextTick: saved?.pendingTurn?.prompts.some(entry => entry.response !== null) ?? false,
      });
      store.save({ version: 6, engine: engine.snapshot(), pendingTurn: saved?.pendingTurn ?? null });
      console.error(`Foreign Message queued for Tick ${tick}.`);
    }
    console.error(`${saved ? "Resuming" : "Saving"} game: ${path}`);
    if (gemini) console.error(`Using Gemini model: ${gemini.model}; thinking level: ${gemini.thinkingLevel?.toLowerCase() ?? "model default"}`);
    const result = await runGame(engine, client, { store, maxTicks, usageSummary });
    if (!values.mock) console.error(`Run ended: ${result.reason}; ${result.resolvedTicks} ticks resolved; ${result.promptsSent} turn prompts sent; ${result.summariesGenerated} memory summaries; winner: ${result.winnerId ?? "none"}`);
  } finally {
    if (!values.mock && usageSummary.calls > 0) console.error(usageSummary.format());
    store.close();
  }
}

try { await main(); }
catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
