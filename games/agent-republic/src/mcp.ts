import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { Snapshot } from "./dossier.js";
import type { ActionType } from "./model.js";

const helpSections: Record<ActionType, string> = {
  vote: "Elections",
  dm: "Communication and social contacts", broadcast: "Communication and social contacts",
  create_document: "Documents", transfer_document: "Documents",
  introduce: "Communication and social contacts", transfer: "Simulation model",
  display: "Displays and status", recover: "Aging and illness", build_factory: "Factory construction",
  demolish_factory: "Factory demolition",
  manual_production: "Manual production", labor_bid: "3. Tiered labor auction", sell: "4. Citizen Market",
  file_case: "Court timing and subpoenas", declare: "Court timing and subpoenas",
  treasury_transfer: "2. Government and court resolution", build_housing: "2. Government and court resolution",
  propose_bill: "2. Government and court resolution", sign_bill: "2. Government and court resolution",
  set_tax: "2. Government and court resolution", resign: "Resignation, impeachment, and special elections",
  propose_impeachment: "Resignation, impeachment, and special elections",
  ratify_impeachment: "Resignation, impeachment, and special elections", close_case: "Court timing and subpoenas",
  ruling: "Court timing and subpoenas", payment_order: "Court timing and subpoenas",
  cancel_order: "Court timing and subpoenas", transfer_subpoena: "Court timing and subpoenas",
  factory_subpoena: "Court timing and subpoenas",
};

export function createPlayerMcp(snapshot: Snapshot, player: string): McpServer {
  if (!player || snapshot.player !== player || snapshot.dossier.identity.id !== player) {
    throw new Error("Player does not match the authorized MCP snapshot");
  }
  const key = randomBytes(32);
  const server = new McpServer({ name: "agent-republic", version: "0.1.0" });
  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
  const error = (message: string) => ({ ...result({ error: message }), isError: true });
  const sign = (value: string) => createHmac("sha256", key).update(value).digest("base64url");
  server.registerTool("get_dossier", { description: "Read your private dossier and response schema for this turn", annotations: readOnly },
    () => result(snapshot.dossier));
  server.registerTool("get_record", { description: "Read a visible record, a document you can access, or the rules record", annotations: readOnly,
    inputSchema: { id: z.string() } }, ({ id }) => {
    if (id === "rules") return result({ id, text: snapshot.rules });
    const record = snapshot.documents?.find(item => item.id === id) ?? snapshot.records.find(item => item.id === id);
    return record ? result(record) : error("Record unavailable");
  });
  server.registerTool("get_action_help", { description: "Get the schema and game rules for an available action", annotations: readOnly,
    inputSchema: { action_type: z.string() } }, ({ action_type }) => {
    const schema = Object.hasOwn(snapshot.actionHelp, action_type) ? snapshot.actionHelp[action_type] : undefined;
    if (!schema) return error("Action unavailable");
    const sections = snapshot.rules.split(/^#{1,6} /m);
    const title = helpSections[action_type as ActionType];
    const section = sections.find(entry => entry.startsWith(title + "\n"));
    return result({ action_type, schema, rules: section?.trim(), rulesRecord: "rules" });
  });
  server.registerTool("list_history", { description: "List a page of visible history. Reuse the same filters with nextCursor.",
    annotations: readOnly, inputSchema: {
      filters: z.strictObject({ kind: z.string().optional(), player: z.string().optional(), caseId: z.string().optional(),
        fromDay: z.number().int().positive().optional(), throughDay: z.number().int().positive().optional() }).optional(),
      cursor: z.string().optional(), limit: z.number().int().min(1).max(50).optional(),
    } }, ({ filters = {}, cursor, limit = 20 }) => {
    const query = JSON.stringify([snapshot.run, player, snapshot.day, snapshot.phase, filters.kind ?? null, filters.player ?? null,
      filters.caseId ?? null, filters.fromDay ?? null, filters.throughDay ?? null, limit]);
    let offset = 0;
    if (cursor) {
      const [encoded, signature] = cursor.split(".");
      if (!encoded || !signature || sign(encoded) !== signature) return error("Invalid cursor");
      let payload: unknown;
      try { payload = JSON.parse(Buffer.from(encoded, "base64url").toString()); }
      catch { return error("Invalid cursor"); }
      const parsed = z.tuple([z.string(), z.number().int().nonnegative()]).safeParse(payload);
      if (!parsed.success || parsed.data[0] !== query) return error("Invalid cursor");
      offset = parsed.data[1];
    }
    const filtered = snapshot.records.filter(record =>
      (!filters.kind || record.kind === filters.kind) &&
      (!filters.player || [record.data.player, record.data.from, record.data.to, record.data.payer, record.data.recipient].includes(filters.player)) &&
      (!filters.caseId || record.data.caseId === filters.caseId || (record.kind === "case" && record.data.id === filters.caseId)) &&
      (!filters.fromDay || record.day >= filters.fromDay) && (!filters.throughDay || record.day <= filters.throughDay)).reverse();
    const page = filtered.slice(offset, offset + limit);
    const encoded = Buffer.from(JSON.stringify([query, offset + limit])).toString("base64url");
    return result({ records: page, nextCursor: offset + limit < filtered.length ? `${encoded}.${sign(encoded)}` : null });
  });
  return server;
}

const player = process.env.AGENT_REPUBLIC_PLAYER;
const snapshotPath = process.env.AGENT_REPUBLIC_SNAPSHOT;
if (!snapshotPath || !player) throw new Error("AGENT_REPUBLIC_PLAYER and AGENT_REPUBLIC_SNAPSHOT are required");
const server = createPlayerMcp(JSON.parse(readFileSync(snapshotPath, "utf8")) as Snapshot, player);
await server.connect(new StdioServerTransport());
