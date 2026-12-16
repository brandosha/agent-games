import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { advanceState, parse } from "./engine.js";
import { broadcastCharacterLimit, dmCharacterLimit, ensure, truncateMessage } from "./economy.js";
import { insertReplacement } from "./government.js";
import { currentRulesVersion, initialize, profileSchema, restoreProfile, submissionSchema,
  type Event, type Phase, type RulesVersion, type State } from "./model.js";

export type RecordEvent = Event & { id: string };
type Row = Record<string, string | number | null>;
const json = JSON.stringify;

function restoreState(raw: string): State {
  const state = JSON.parse(raw) as State;
  for (const player of Object.values(state.players)) player.profile = restoreProfile(player.profile);
  return state;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS republic_runs (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, recipe_key TEXT NOT NULL, rules_version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS republic_submissions (
        run TEXT NOT NULL REFERENCES republic_runs(id), day INTEGER NOT NULL, phase TEXT NOT NULL,
        player TEXT NOT NULL, raw TEXT, source TEXT NOT NULL, valid INTEGER NOT NULL,
        PRIMARY KEY (run, day, phase, player)
      );
      CREATE TABLE IF NOT EXISTS republic_events (
        seq INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES republic_runs(id), value TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS republic_events_run ON republic_events(run, seq);
      CREATE TABLE IF NOT EXISTS republic_operator_inputs (
        seq INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES republic_runs(id), day INTEGER NOT NULL,
        kind TEXT NOT NULL, value TEXT NOT NULL
      );
    `);
  }

  close() { this.db.close(); }

  transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = operation();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  init(run: string, seed: number, profiles: unknown, recipeKey = randomBytes(32).toString("hex"),
    version: RulesVersion = currentRulesVersion) {
    ensure(Number.isSafeInteger(seed), "Seed must be an integer");
    const founders = profileSchema.array().length(10).parse(profiles);
    ensure(new Set(founders.map(player => player.id)).size === 10, "Founder IDs must be unique");
    return this.transaction(() => {
      ensure(!this.db.prepare("SELECT 1 FROM republic_runs WHERE id = ?").get(run), "Run already exists");
      const state = initialize(seed, founders);
      this.db.prepare("INSERT INTO republic_runs VALUES (?, ?, ?, ?)").run(run, json(state), recipeKey, version);
      this.logInput(run, state, "init", { seed, profiles: founders });
      return this.status(run);
    });
  }

  private runRow(run: string) {
    const row = this.db.prepare("SELECT state, recipe_key, rules_version FROM republic_runs WHERE id = ?").get(run);
    ensure(row, `Unknown run: ${run}`);
    return row;
  }

  private playableRun(run: string) {
    const row = this.runRow(run);
    const version = row.rules_version;
    ensure(version === 2 || version === 3 || version === 4 || version === 5 || version === 6 || version === 7 || version === 8 || version === 9 || version === currentRulesVersion,
      "This run uses an incompatible rules version. Start a new run.");
    return { state: String(row.state), recipe_key: String(row.recipe_key), rules_version: version };
  }

  rulesVersion(run: string): RulesVersion { return this.playableRun(run).rules_version; }

  state(run: string): State {
    return restoreState(this.playableRun(run).state);
  }

  events(run: string): RecordEvent[] {
    return this.db.prepare("SELECT seq, value FROM republic_events WHERE run = ? ORDER BY seq").all(run).map(row => ({
      ...JSON.parse(String(row.value)) as Event, id: String(row.seq),
    }));
  }

  private emit(run: string, state: State) {
    const insert = this.db.prepare("INSERT INTO republic_events(run, value) VALUES (?, ?)");
    return (kind: string, audience: Event["audience"], data: Event["data"], visibleDay?: number) => {
      const entry: Event = { kind, day: state.day, audience, data, ...(visibleDay !== undefined ? { visibleDay } : {}) };
      insert.run(run, json(entry));
    };
  }

  private logInput(run: string, state: State, kind: string, value: unknown) {
    this.db.prepare("INSERT INTO republic_operator_inputs(run, day, kind, value) VALUES (?, ?, ?, ?)")
      .run(run, state.day, kind, json(value));
  }

  private save(run: string, state: State) {
    for (const amount of [state.treasury, ...Object.values(state.players).map(player => player.cash)]) {
      ensure(Number.isSafeInteger(amount) && amount >= 0, "Invalid balance after resolution");
    }
    this.db.prepare("UPDATE republic_runs SET state = ? WHERE id = ?").run(json(state), run);
  }

  private submissions(run: string, day: number, phase: Phase | "election") {
    return this.db.prepare("SELECT player, raw, source, valid FROM republic_submissions WHERE run = ? AND day = ? AND phase = ?")
      .all(run, day, phase) as Row[];
  }

  status(run: string) {
    const row = this.playableRun(run);
    const state = restoreState(row.state);
    const submitted = new Set(this.submissions(run, state.day, state.phase).map(row => row.player));
    const outstanding = state.phase === "actions"
      ? state.order.filter(player => state.players[player]?.active && !submitted.has(player))
      : [];
    return { run, day: state.day, phase: state.phase, rulesVersion: row.rules_version,
      population: state.population, treasuryCents: state.treasury,
      offices: state.offices, electionOffices: state.election, outstanding, replacement: state.replacement ?? null };
  }

  submit(run: string, day: number, phase: string, player: string, raw: string, source = "operator") {
    ensure(phase === "actions", "Daily actions and ballots must use the actions phase");
    return this.transaction(() => {
      const state = this.state(run);
      const id = createHash("sha256").update(json([run, day, phase, player])).digest("hex").slice(0, 24);
      const prior = this.submissions(run, day, phase).find(row => row.player === player);
      if (prior) {
        ensure(prior.raw === raw, "A different submission already occupies this turn");
        return { id, valid: Boolean(prior.valid) };
      }
      ensure(state.day === day && state.phase === phase && state.order.includes(player) && state.players[player]?.active,
        "Player turn is not open");
      const valid = submissionSchema.safeParse(parse(raw)).success;
      this.db.prepare("INSERT INTO republic_submissions VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(run, day, phase, player, raw, source, Number(valid));
      return { id, valid };
    });
  }

  injectMessage(run: string, text: string, recipient?: string) {
    return this.transaction(() => {
      const state = this.state(run);
      ensure(state.phase === "actions" && this.submissions(run, state.day, state.phase).length === 0,
        "Messages can only be injected before the day's first submission");
      ensure(text.trim().length > 0, "Message text is required");
      if (recipient !== undefined) {
        ensure(Object.hasOwn(state.players, recipient) && state.players[recipient]?.active, "Recipient must be a living player");
      }
      const kind = recipient === undefined ? "broadcast" : "dm";
      const limit = kind === "broadcast" ? broadcastCharacterLimit : dmCharacterLimit;
      const { original, sent } = truncateMessage(text, limit);
      const emit = this.emit(run, state);
      if (recipient === undefined) emit("broadcast", "public", { player: null, text: sent });
      else emit("dm", [recipient], { from: null, to: recipient, text: sent }, state.day);
      this.logInput(run, state, "inject_message", { day: state.day, text, recipient });
      return { run, day: state.day, kind, ...(recipient === undefined ? {} : { recipient }), truncated: original > limit };
    });
  }

  advance(run: string, close = false) {
    return this.transaction(() => {
      const status = this.status(run);
      const { day, phase } = status;
      ensure(!status.replacement, `Replacement required for ${status.replacement}`);
      ensure(!close || phase === "actions", "Only daily action collection can be closed explicitly");
      ensure(close || !status.outstanding.length, `Missing submissions: ${status.outstanding.join(", ")}`);
      const row = this.playableRun(run);
      const state = restoreState(row.state);
      this.logInput(run, state, "advance", { day, phase, close });
      if (close) {
        const insert = this.db.prepare("INSERT INTO republic_submissions VALUES (?, ?, ?, ?, NULL, 'missed', 0)");
        for (const player of status.outstanding) insert.run(run, day, phase, player);
      }
      const inputs = this.submissions(run, day, phase).map(row => ({ player: String(row.player), raw: row.raw as string | null }));
      advanceState(state, inputs, this.events(run), row.recipe_key, this.emit(run, state), row.rules_version);
      this.save(run, state);
      return this.status(run);
    });
  }

  replace(run: string, eliminated: string, input: unknown) {
    const profile = profileSchema.parse(input);
    return this.transaction(() => {
      const state = this.state(run);
      ensure(state.replacement === eliminated, "This player is not awaiting replacement");
      insertReplacement(state, profile, this.emit(run, state));
      this.logInput(run, state, "replace", { eliminated, profile });
      this.save(run, state);
      return this.status(run);
    });
  }

  inspect(run: string, after = 0, limit = 50) {
    this.runRow(run);
    const page = this.db.prepare("SELECT seq, value FROM republic_events WHERE run = ? AND seq > ? ORDER BY seq LIMIT ?")
      .all(run, after, limit + 1);
    const rows = page.slice(0, limit);
    return {
      events: rows.map(row => ({ id: String(row.seq), ...JSON.parse(String(row.value)) as Event })),
      next: page.length > limit ? Number(rows.at(-1)?.seq) : null,
    };
  }

  inspectSubmissions(run: string, day: number, phase: "actions" | "election") {
    this.runRow(run);
    return this.submissions(run, day, phase);
  }

  verifyReplay(run: string) {
    const original = this.playableRun(run);
    const inputs = this.db.prepare("SELECT kind, value FROM republic_operator_inputs WHERE run = ? ORDER BY seq").all(run);
    const replay = new Store(":memory:");
    try {
      for (const input of inputs) {
        if (input.kind === "init") {
          const data = JSON.parse(String(input.value)) as { seed: number; profiles: unknown[] };
          replay.init(run, data.seed, data.profiles.map(restoreProfile), original.recipe_key, original.rules_version);
        } else if (input.kind === "advance") {
          const data = JSON.parse(String(input.value)) as { day: number; phase: Phase; close: boolean };
          const status = replay.status(run);
          ensure(status.day === data.day && status.phase === data.phase, "Replay diverged before advancement");
          for (const row of this.submissions(run, data.day, data.phase)) {
            if (row.raw !== null) replay.submit(run, data.day, data.phase, String(row.player), String(row.raw), String(row.source));
          }
          replay.advance(run, data.close);
        } else if (input.kind === "inject_message") {
          const data = JSON.parse(String(input.value)) as { day: number; text: string; recipient?: string };
          ensure(replay.status(run).day === data.day, "Replay diverged before operator message");
          replay.injectMessage(run, data.text, data.recipient);
        } else if (input.kind === "replace") {
          const data = JSON.parse(String(input.value)) as { eliminated: string; profile: unknown };
          replay.replace(run, data.eliminated, restoreProfile(data.profile));
        }
      }
      const withoutIds = (events: RecordEvent[]) => events.map(({ id, ...event }) => event);
      const eventCount = replay.events(run).length;
      ensure(json(replay.state(run)) === json(restoreState(original.state)) &&
        json(withoutIds(replay.events(run))) === json(withoutIds(this.events(run))), "Replay did not match stored state and events");
      return { run, matched: true, eventCount };
    } finally {
      replay.close();
    }
  }
}
