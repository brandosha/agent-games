import { DatabaseSync } from "node:sqlite";
import { GameCheckpointSchema, type GameCheckpoint, type GameStore, type ModelCall } from "./checkpoint.js";

const APPLICATION_ID = 0x41474d45;
const modelCallsTable = `CREATE TABLE model_calls (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, tick INTEGER NOT NULL,
  system_prompt TEXT NOT NULL, user_prompt TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'stopped', 'error')),
  kind TEXT NOT NULL CHECK (kind IN ('turn', 'memory_summary')),
  response_json TEXT, error TEXT, metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
)`;

/** One game per SQLite file, with append-only checkpoints and a private model-call audit log. */
export class SqliteGameStore implements GameStore {
  private readonly db: DatabaseSync;
  private revision = 0;
  private readonly readOnly: boolean;

  constructor(path: string, options: { readOnly?: boolean } = {}) {
    this.readOnly = options.readOnly ?? false;
    this.db = new DatabaseSync(path, { readOnly: this.readOnly });
    try {
      this.db.exec("PRAGMA busy_timeout = 5000");
      const app = this.db.prepare("PRAGMA application_id").get() as { application_id: number };
      const version = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
      const tables = this.db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all();
      if (this.readOnly && app.application_id !== APPLICATION_ID) throw new Error("This database does not belong to agent-games");
      if (app.application_id !== APPLICATION_ID && (app.application_id !== 0 || tables.length > 0 || version.user_version !== 0)) {
        throw new Error("This database does not belong to agent-games");
      }
      if (app.application_id === APPLICATION_ID && ![3, 4].includes(version.user_version)) throw new Error("Unsupported game database version");
      if (!this.readOnly) this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
      if (app.application_id === 0) {
        this.db.exec(`BEGIN IMMEDIATE;
          CREATE TABLE checkpoints (
            id INTEGER PRIMARY KEY,
            saved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            payload TEXT NOT NULL CHECK (json_valid(payload))
          );
          ${modelCallsTable};
          PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = 4;
          COMMIT;`);
      }
      if (app.application_id === APPLICATION_ID && version.user_version === 3 && !this.readOnly) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          // Recheck under the write lock in case another opener just migrated.
          const current = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
          if (current.user_version === 3) {
            this.db.exec("ALTER TABLE model_calls ADD COLUMN metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)); PRAGMA user_version = 4;");
          }
          this.db.exec("COMMIT");
        } catch (error) { this.db.exec("ROLLBACK"); throw error; }
      }
      this.revision = this.latestRevision();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  load(): GameCheckpoint | null {
    const row = this.db.prepare("SELECT id, payload FROM checkpoints ORDER BY id DESC LIMIT 1").get() as { id: number; payload: string } | undefined;
    if (!row) { this.revision = 0; return null; }
    const checkpoint = GameCheckpointSchema.parse(JSON.parse(row.payload));
    this.revision = row.id;
    return checkpoint;
  }

  save(checkpoint: GameCheckpoint, call?: ModelCall): void {
    if (this.readOnly) throw new Error("Cannot save through a read-only game store");
    const payload = JSON.stringify(GameCheckpointSchema.parse(checkpoint));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.latestRevision() !== this.revision) throw new Error("Game database changed in another process; reload before continuing");
      const result = this.db.prepare("INSERT INTO checkpoints (payload) VALUES (?)").run(payload);
      if (call) {
        this.db.prepare(`INSERT INTO model_calls (id, agent_id, tick, system_prompt, user_prompt, status, response_json, error, kind, metadata_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET status = excluded.status, response_json = excluded.response_json,
            error = excluded.error, metadata_json = excluded.metadata_json, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`)
          .run(call.id, call.agentId, call.tick, call.prompt.systemPrompt, call.prompt.userPrompt,
            call.status, JSON.stringify(call.response) ?? null, call.error, call.kind, JSON.stringify(call.metadata) ?? null);
      }
      this.db.exec("COMMIT");
      this.revision = Number(result.lastInsertRowid);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void { this.db.close(); }

  private latestRevision(): number {
    return (this.db.prepare("SELECT coalesce(max(id), 0) AS revision FROM checkpoints").get() as { revision: number }).revision;
  }
}
