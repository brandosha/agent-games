import { GameEngine, DEFAULT_AGENTS, type EngineOptions } from "../src/index.js";

/** Small balances and auction prices isolate existing action/loop tests from the
 * standard game's financing requirements. Full rule coverage uses GameEngine directly. */
export function fixtureGame(options: EngineOptions = {}): GameEngine {
  const count = (options.agents ?? DEFAULT_AGENTS).length;
  const engine = new GameEngine({ startingBalances: Array<number>(count).fill(25), ...options });
  engine.state.bondAuction = { minimumBid: 1, payout: 100 };
  engine.state.publicFeed = [];
  return engine;
}
