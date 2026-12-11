// Read-only layout comparison. Character prefixes are NOT provider cache tokens.
import { DatabaseSync } from "node:sqlite";
import { buildAgentPrompt, GameCheckpointSchema } from "../dist/src/index.js";

const path = process.argv[2];
if (!path) throw new Error("Usage: node scripts/prompt-reuse-report.mjs PATH_TO_GAME.sqlite (run npm run build first)");
const db = new DatabaseSync(path, { readOnly: true });
const common = (a, b) => {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
};
const render = prompt => `${prompt.systemPrompt}\n\n${prompt.userPrompt}`;
try {
  const turns = new Map();
  for (const row of db.prepare("SELECT payload FROM checkpoints ORDER BY id").iterate()) {
    const checkpoint = GameCheckpointSchema.parse(JSON.parse(row.payload));
    const { engine, pendingTurn } = checkpoint;
    if (!pendingTurn || turns.has(engine.state.tick)) continue;
    // Use historical prepared snapshots and their original prompts together.
    // No store is opened for writing and no model is called.
    const entries = pendingTurn.prompts.map(entry => ({
      agentId: entry.agentId,
      old: render(entry.prompt),
      next: render(buildAgentPrompt(entry.agentId, engine.state.tick, engine.state)),
      memory: engine.state.agents[entry.agentId].memorySummary,
      memoryThroughTick: engine.state.agents[entry.agentId].memoryThroughTick,
    }));
    turns.set(engine.state.tick, entries);
  }
  let oldAcross = 0, nextAcross = 0, acrossCount = 0;
  let oldWithin = 0, nextWithin = 0, withinCount = 0;
  for (const [tick, entries] of turns) {
    for (let i = 1; i < entries.length; i++) {
      oldAcross += common(entries[i - 1].old, entries[i].old);
      nextAcross += common(entries[i - 1].next, entries[i].next);
      acrossCount++;
    }
    if (tick % 10 === 1) continue;
    for (const entry of entries) {
      const previous = turns.get(tick - 1)?.find(other => other.agentId === entry.agentId);
      if (!previous || previous.memory !== entry.memory || previous.memoryThroughTick !== entry.memoryThroughTick) continue;
      oldWithin += common(previous.old, entry.old);
      nextWithin += common(previous.next, entry.next);
      withinCount++;
    }
  }
  const comparison = (pairs, before, after) => ({ pairs,
    meanPreviousPrefixCharacters: pairs ? Math.round(before / pairs) : null,
    meanNewPrefixCharacters: pairs ? Math.round(after / pairs) : null });
  console.log(JSON.stringify({
    measurement: "Common visible character prefixes; not token counts or measured provider cache hits. Historical prompts may include multiple layouts.",
    preparedTicks: turns.size,
    betweenPlayers: comparison(acrossCount, oldAcross, nextAcross),
    consecutiveTicksSamePlayer: comparison(withinCount, oldWithin, nextWithin),
  }, null, 2));
} finally { db.close(); }
