import { Codex, type Thread, type ThreadItem, type Usage } from "@openai/codex-sdk";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapPrompt, createSnapshot } from "./dossier.js";
import { ensure } from "./economy.js";
import type { Store } from "./store.js";

export const firstTestModel = "gpt-6-luna";
const gameTools = new Set(["get_dossier", "list_history", "get_record", "get_action_help"]);

function summarizeTool(item: ThreadItem) {
  switch (item.type) {
    case "mcp_tool_call":
      return {
        id: item.id, type: item.type, server: item.server, tool: item.tool,
        arguments: item.arguments, status: item.status, error: item.error?.message,
        expected: item.server === "agent_republic" && gameTools.has(item.tool),
      };
    case "command_execution":
      return { id: item.id, type: item.type, command: item.command, status: item.status,
        exitCode: item.exit_code, expected: false };
    case "web_search":
    case "file_change":
      return { ...item, expected: false };
    case "agent_message":
    case "reasoning":
    case "todo_list":
    case "error":
      return undefined;
    default:
      // Some CLI versions emit additional tool items beyond the installed SDK's types.
      return { ...(item as object), expected: false };
  }
}

type TurnAudit = {
  threadId: string | null;
  usage: Usage | null;
  reasoningSummaries: { id: string; text: string }[];
  toolCalls: NonNullable<ReturnType<typeof summarizeTool>>[];
  diagnostics: string[];
};

export class CollectionError extends Error {
  constructor(error: unknown, readonly audit: TurnAudit) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

async function auditedTurn(thread: Thread, prompt: string) {
  const audit: TurnAudit = { threadId: null, usage: null, reasoningSummaries: [], toolCalls: [], diagnostics: [] };
  const items = new Map<string, ThreadItem>();
  let response: string | undefined;
  let finished = false;
  try {
    const { events } = await thread.runStreamed(prompt, { signal: AbortSignal.timeout(120_000) });
    for await (const event of events) {
      switch (event.type) {
        case "thread.started": audit.threadId = event.thread_id; break;
        case "item.started":
        case "item.updated":
        case "item.completed":
          items.set(event.item.id, event.item);
          if (event.type === "item.completed" && event.item.type === "agent_message" &&
            event.item.phase !== "commentary" && event.item.phase !== "partial_answer") response = event.item.text;
          break;
        case "turn.completed":
          finished = true;
          audit.usage = event.usage;
          break;
        case "turn.failed": throw new Error(event.error.message);
        case "error": audit.diagnostics.push(event.message); break;
      }
    }
    ensure(finished && response !== undefined, audit.diagnostics.at(-1) ?? "Codex did not return a completed submission");
    return { response, audit };
  } catch (error) {
    throw new CollectionError(error, audit);
  } finally {
    for (const item of items.values()) {
      if (item.type === "reasoning") audit.reasoningSummaries.push({ id: item.id, text: item.text });
      else if (item.type === "error") audit.diagnostics.push(item.message);
      else {
        const tool = summarizeTool(item);
        if (tool) audit.toolCalls.push(tool);
      }
    }
  }
}

export async function collectPlayer(store: Store, run: string, player: string, model = firstTestModel) {
  const snapshot = createSnapshot(store, run, player);
  const cwd = join(homedir(), ".agent-republic", "collector-work");
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  ensure(readdirSync(cwd).length === 0, "Agent Republic collector working directory must be empty");
  const dir = mkdtempSync(join(tmpdir(), "agent-republic-turn-"));
  try {
    const snapshotPath = join(dir, "dossier.json");
    const codexHome = join(dir, "codex");
    mkdirSync(codexHome, { mode: 0o700 });
    writeFileSync(snapshotPath, JSON.stringify(snapshot), { mode: 0o600 });
    const authPath = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
    if (!process.env.CODEX_API_KEY && !process.env.OPENAI_API_KEY && existsSync(authPath)) {
      copyFileSync(authPath, join(codexHome, "auth.json"));
    }
    const env: Record<string, string> = { CODEX_HOME: codexHome };
    for (const name of ["PATH", "HOME", "TMPDIR", "LANG", "SSL_CERT_FILE", "SSL_CERT_DIR", "CODEX_API_KEY", "OPENAI_API_KEY"]) {
      const value = process.env[name];
      if (value) env[name] = value;
    }
    const codex = new Codex({
      env,
      ...(process.env.AGENT_REPUBLIC_CODEX_BIN ? { codexPathOverride: process.env.AGENT_REPUBLIC_CODEX_BIN } : {}),
      config: {
        features: { shell_tool: false, unified_exec: false, apps: false, plugins: false },
        mcp_servers: {
          agent_republic: {
            command: process.execPath,
            args: [fileURLToPath(new URL("./mcp.js", import.meta.url))],
            required: true,
            env: { AGENT_REPUBLIC_PLAYER: player, AGENT_REPUBLIC_SNAPSHOT: snapshotPath },
          },
        },
      },
    });
    const thread = codex.startThread({
      model, workingDirectory: cwd, skipGitRepoCheck: true, sandboxMode: "read-only",
      approvalPolicy: "never", networkAccessEnabled: false, webSearchMode: "disabled",
    });
    const prompt = `${bootstrapPrompt()}\n\n${JSON.stringify(snapshot.dossier, null, 2)}`;
    const { response, audit } = await auditedTurn(thread, prompt);
    try {
      return { ...store.submit(run, snapshot.day, snapshot.phase, player, response, `codex:${model}`), audit };
    } catch (error) {
      throw new CollectionError(error, audit);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
