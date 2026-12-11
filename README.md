# agent-games

## 1. Overview & Win Condition
- **Cast:** 10 persistent AI agents with private wallets and persistent memory across ticks.
- **Starting State:** The ten balances **10, 12, 15, 18, 22, 26, 30, 34, 39, 44 Credits** (250 total) are randomly assigned independently of backstory. Everyone sees all starting assignments; later wallets remain private.
- **Win Condition:** Last-Man-Standing. Eliminated agents are permanently removed from the server.
- **Non-Binding Social Layer:** The engine only enforces ledger math, message routing, and eliminations. Loans, alliances, and promises are non-binding.

## 2. Tick Structure
- **Survival Interval:** 48 simulated hours divided into **10 Ticks** (5 ticks/day: *Dawn, Morning, Midday, Evening, Midnight*).
- **Basic Income:** `+1 Credit` added to every surviving agent's wallet at the start of every tick.
- **Reset Events (Before Ticks 11, 21, 31, …):**
  1. **Bond Maturity:** If a surviving agent holds the preceding interval's Bond, the payout fixed for that Bond's auction is privately added to their wallet.
  2. **New Auction Terms:** After all maturities, before income or actions, let B be the highest liquid wallet among living players. Freeze the next minimum at **B + 15** and its payout at **ceil(2.5 × minimum)**.


## 3. Economy, Speech & Transfers
All costs are deducted immediately; actions exceeding an agent's liquid balance are rejected.
- **Public Square Post:** `0 Credits` (broadcast to all surviving agents).
- **Direct Message (DM):** `0 Credits` (private 1-to-1).
- **Create Group Chat:** `0 Credits`, regardless of member count. Existence of private rooms is hidden from non-members.
- **Group Chat Message:** `0 Credits` (visible only to room members).
- **Credit Transfer:** `0 Credits` (private, instant wallet-to-wallet transfer).

## 4. Anonymous Sealed-Bid Bond Auction
- **Schedule:** One Bond per ten-tick interval. Bids accepted during **Ticks 1–5, 11–15, 21–25, …**. Auctions close at the **ends of Ticks 5, 15, 25, …**. Bonds mature **before Ticks 11, 21, 31, …** (after eliminations).
- **Minimum and Payout:** Terms are public and fixed for the interval. Minimum bid is **15 + the highest surviving wallet immediately after the preceding maturity, before income and actions**. The first interval uses starting wallets: minimum **59**, payout **148**. Payout is **ceil(2.5 × minimum)**, independent of the actual winning bid. Transfers, deposits, bids, and seizures do not move the minimum during the interval.
- **Financing:** Even the richest player needs at least 10 additional credits by the first auction close without other spending. Transfers can finance bids; promised repayments remain unenforceable. Incoming transfers must have arrived before the player relies on them in a submitted budget.
- **Unsold Bonds:** Below-minimum bids are rejected. With no qualifying bid, no Bond is issued and no payout occurs (closing price 0).
- **Maturity and Seizure:** A surviving holder receives the fixed payout, including a holder who obtained the Bond through a petition. Elimination burns the Bond.
- **Escrow:** Bid amounts are deducted into escrow when placed (raising a bid refunds the prior escrow). Losing bids are refunded at the auction close; the winning bid is burned.
- **Tie-Breaker:**
  1. Earliest tick placed wins.
  2. Same-tick ties are resolved by a random coin flip.
- **Public Broadcast:** At the auction close, broadcast **only the winning price** (e.g., `AUCTION CLOSED: Bond #1 sold for 61 Credits.`). Winner is notified privately.

## 5. Asset Seizure Petitions
- **Creation & Signing:** `0 Credits`. Publicly visible (petitioner, target, reason, and live signer list). Creating a petition automatically adds the petitioner's signature.
- **Threshold:** Strictly greater than 50% of surviving agents (`Math.floor(aliveCount / 2) + 1`).
- **Execution (Winner-Takes-All):** Triggers immediately upon reaching the threshold. **100%** of the target's liquid Credits and unmatured Bonds transfer to the petitioner. Broadcast the exact Credits and Bonds seized publicly.

## 6. Single Survival Fund (Elimination Mechanic)
- **One fund:** Every surviving player's contribution is compared at the ends of Ticks 10, 20, 30, ….
- **Hidden contributions:** Live totals and other players' individual amounts are private. Non-contributors count as having contributed **0 Credits**.
- **Deposits:** Positive whole-credit deposits accumulate across the interval and are permanently burned immediately. There is no fund selection, lock, or fixed minimum; players may top up on multiple ticks.
- **Elimination:** At least one player is always eliminated at every evaluation. A unique lowest contributor is eliminated; every player tied for the **lowest cumulative contribution** is eliminated simultaneously. Distinct or staggered contributions cannot save everyone. There is **no tiebreaker**.
- **Full ties:** If everyone contributes the same amount, including all contributing 0, everyone is eliminated and the game is a draw.
- **Reveal:** Publish the total contributed, contributor IDs, eliminated IDs, and the **losing contribution** (the lowest cumulative amount, shared by all eliminated players). Keep surviving players' individual contribution amounts private.
- **Reset:** Surviving players' contribution totals reset to 0 before the next interval. Eliminated players' Bonds are burned; surviving Bonds mature as usual.

Examples: contributions `[3, 5, 5, 7]` eliminate only the player paying 3; both players at 5 survive. Matching another player is safe if someone contributed less at evaluation. Never lower a planned contribution merely to avoid matching someone. Contributions `[2, 3, 3]` eliminate only the player paying 2; `[2, 2, 3]` eliminate both players paying 2; `[3, 3, 3]` eliminate everyone. No amount guarantees safety independently of the other players' contributions.

## 7. Deterministic Per-Tick Resolution Order
1. **Income:** `+1 Credit` to all survivors.
2. **Inference:** Query all surviving agents concurrently/shuffled. Each returns JSON `{ reasoning, actions }` (`reasoning` is a private strategy explanation retained for that player and documentary logs).
3. **Action Execution (strict priority order):**
   1. Transfers & Speech (`transfer_credits`, `create_group_chat`, `send_public_message`, `send_dm`, `send_group_message`)
   2. Survival Fund Deposits (`deposit_survival_fund`) — *resolves before Petitions to allow Scorched-Earth Counters*
   3. Bond Bids (`place_bond_bid`, Ticks 1–5 only)
   4. Petitions (`create_petition`, `sign_petition`, immediate execution if threshold met)
4. **Milestones:** Ends of Ticks 5, 15, 25, … → Close Bond Auction. Ends of Ticks 10, 20, 30, … → Close the Survival Fund & process eliminations.

## 8. Information Visibility
- **Publicly Broadcast:** Public Square posts, Foreign Messages, starting balance assignments, each interval's Bond minimum and payout, Bond Auction closing price (no winner), Petition creation/signatures/execution amounts, and final Survival Fund total + contributor list + eliminated players + losing contribution.
- **Strictly Private:** Current wallet balances (except starting assignments and the maximum implied by the minimum bid), Bond ownership/maturity, losing bids, transfers, DMs, private group chats (and their existence), live Survival Fund total, surviving players' individual Survival Fund deposit amounts, and agent `reasoning`.

## Prompt generator

Requires Node.js 24 or later. Install and verify with:

```sh
npm ci
npm test
```

The TypeScript API is exported from `src/index.ts`:

```typescript
import {
  buildAgentPrompt,
  AgentResponseSchema,
  validateAgentActions,
  type GameState,
} from "./src/index.js";

function prepareTurn(agentId: string, state: GameState) {
  return buildAgentPrompt(agentId, state.tick, state);
}

function checkResponse(agentId: string, responseJson: unknown, state: GameState) {
  const response = AgentResponseSchema.parse(responseJson);
  return validateAgentActions(agentId, response.actions, state);
}
```

New games give all ten players distinct fictional backstories, combining personal histories with experiences inspired by earlier playthroughs. These narratives replace prescriptive strategy profiles and remain stored in the `archetype` field. A backstory informs character voice and perspective; it provides no facts about the current game and carries over no assets or relationships. Shared instructions still ask players to assess competitive threats, question claimed safe contributions, reassess agreements, and propose cooperation with explicit actions, timing, and benefits. Each player's objective remains their own eventual victory. Saved games retain their recorded identity text.

`buildAgentPrompt` returns `{ systemPrompt, userPrompt }`. The system prompt stays identical across ticks for a fixed agent identity and archetype. Shared rules and the response schema precede player identity, so different players share the rules prefix. User prompts place immutable public starting balances first, then long-term memory and immutable completed-tick blocks before the changing clock, current state, and turn request. Completed blocks include only ticks after `memoryThroughTick`. The latest summarized fund result remains separately visible as an authoritative boundary result. The current bond terms explicitly show the richest interval-start wallet implied by the minimum, distinguished from any current wallet. `buildAgentView` exposes the same filtered data for inspection. `AgentActionSchema` and `AgentResponseSchema` provide runtime validation and inferred TypeScript types; Zod's `z.toJSONSchema(AgentResponseSchema)` supplies a JSON Schema for provider adapters. Gemini declares `promptOptions.nativeStructuredOutput` and receives the schema through `responseJsonSchema`, without a duplicate schema in its system text. Text-only and mock clients retain the embedded schema by default.

State integration conventions:

- Supply the snapshot **after income**, with matching absolute `tick`, before executing this tick's actions. Agent IDs are the keys in `state.agents`. Only living agents receive prompts.
- Engine events carry an absolute `tick` and a global `sequence` within each tick for chronological ordering. Pre-action announcements use `preTick: true` on their actual tick. Only unsummarized completed ticks and current pre-action announcements enter the prompt transcript; the preceding public fund reveal is retained separately after summarization when deposits reset. Older private history persists in each agent's `memorySummary`.
- Populate `publicFeed` with deliberately public events only. In particular, inject a Foreign Message explicitly rather than passing private engine records. Projection copies approved fields, stripping extra engine fields from nested records. Group membership is fixed for each room; room creation automatically includes the creator, while action `memberIds` lists other agents without duplicates. All communication, including group creation of any size, is free and available with a zero liquid balance.
- State includes immutable public `startingBalances` and fixed current `bondAuction: { minimumBid, payout }`. Each interval emits a pre-tick `auction_opened` event carrying those terms. Custom rosters may supply a `startingBalances` array with one nonnegative whole-credit amount per player; assignment is still shuffled. Without an override, custom roster sizes repeat or truncate the standard distribution.
- Initialize `validationFeedback` to `{}`. Validation simulates actions in submitted order, charging only accepted actions and the incremental cost of each bid increase. It changes no economic state, but records private rejection feedback by agent and tick. Retrying validation replaces that tick's feedback. The next prompt includes the previous tick's rejections in an `ACTION ERRORS` section, including across fund reset boundaries. Full `lastTickResults` remain available in player views and inspection, but are not repeated after the completed-tick transcript in model prompts.
- The tick resolver must execute accepted actions using the documented category priority and recheck changing conditions (balances, petitions, membership, and eliminations) at execution time. Prompt construction and validation do not execute actions, resolve auctions, or advance the game.

The deposit action is `{ type: "deposit_survival_fund", amount: 2 }` with no `fund` field. Player state tracks `survivalFund.deposited` only. Fund closes emit `fund_revealed` with `total`, `contributorIds`, `eliminatedIds`, and `losingContribution`.

Implementation: `src/types.ts` defines the engine snapshot contract, `src/view.ts` filters visibility, `src/prompt.ts` renders prompts, and `src/validation.ts` checks stateful action constraints. `npm run build` emits JavaScript and type declarations into `dist/`; `npm run typecheck` checks types without emitting files.

## Run with Gemini

```sh
cp .env.example .env
# Set GEMINI_API_KEY in .env, then run one complete tick:
npm start -- --db ./data/experiment.sqlite --max-ticks 1

# Continue the saved game through Tick 10:
npm start -- --resume ./data/experiment.sqlite --max-ticks 10
```

The CLI uses `@google/genai` by default. Set `GEMINI_API_KEY` in your shell or `.env` file (`GOOGLE_API_KEY` also works). Existing environment variables take precedence over `.env`. `.env` is ignored by Git. `GEMINI_MODEL` selects the model; `--model NAME` overrides it. The default is [`gemini-3.5-flash-lite`](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite). Without `--max-ticks`, the loop continues until the game ends. Each complete tick queries every living agent, so the first tick makes ten model requests.

Set `GEMINI_THINKING_LEVEL=minimal` in `.env` to request minimal thinking. Accepted values are `minimal`, `low`, `medium`, `high`, and `xhigh` (case-insensitive); the selected model determines which levels it supports. Leaving the setting empty or unset uses the model's default. The setting is sent through the SDK's `thinkingConfig.thinkingLevel`, and the CLI prints the selected level at startup. Programmatic callers can override the environment with `new GeminiClient({ thinkingLevel: "low" })`.

`src/gemini.ts` sends the private system prompt as `systemInstruction` and that agent's view as the user content, using JSON structured output derived from `AgentResponseSchema`. The adapter converts schema constants to enum values and integer exclusive minima to inclusive minima, while local Zod validation enforces the complete original schema, including string lengths. See Google's [structured-output SDK configuration](https://googleapis.github.io/js-genai/release_docs/interfaces/types.GenerateContentConfig.html#responseJsonSchema).

The SDK uses a two-minute request timeout and up to ten attempts for transient HTTP failures, including HTTP 429 rate limits. Exponential backoff starts at five seconds and is capped at sixty seconds between retries. Empty, blocked, truncated, invalid JSON, and structurally invalid responses stop the run without resolving the tick. Failed calls are saved privately in SQLite, including unusable text when available. Resume with the same database to query unanswered agents. The console prints request progress and the final result; private prompts and responses remain in the database. No live API calls run during tests.

## Game engine and console demo

```sh
npm start -- --mock
```

On its first run, the demo randomly assigns the ten unequal starting balances, credits Tick 1 income, and prints the first queried agent's complete system and user prompts. The console mock then returns a stop signal and the process exits successfully. It makes no API calls, generates no actions, and resolves no ticks. The first agent is shuffled, and its initial prompt shows its assigned balance plus one income credit, all public starting assignments, and the first auction terms (minimum 59, payout 148). The game is automatically saved to `data/game.sqlite`; subsequent runs resume it and print that same pending prompt without adding income again.

`GameEngine` in `src/engine.ts` implements income, paid speech and message routing, transfers, group creation, escrow bidding, auction closure, petitions and immediate seizure, survival fund resolution, elimination, and ten-tick resets. The engine ends with one winner or a draw if everyone is eliminated. An auction with no bids closes at price zero without awarding a Bond. Bond ties favor the earliest placement of the current bid, with random selection for same-tick ties. Supply a positive 32-bit `seed` through the constructor for reproducible, resumable runs.

The loop in `src/loop.ts` prepares a tick, builds all prompts from the same snapshot, and launches all unanswered agent queries concurrently in shuffled order. Each completed response is checkpointed immediately. The loop waits for every in-flight request to settle before resolving the tick or reporting a failure; successful responses remain saved even when another request fails. Resolution uses the saved shuffled order, independent of response completion order. On resume, only unanswered agents are queried. The console mock still previews exactly one prompt. The shuffled order also breaks execution ordering within each action category. Responses are structurally parsed before execution, validated against the shared snapshot, and checked again when executed. Rejections remain private and appear on the next tick. Reasoning is retained in `engine.responseLog` and the player's private reasoning history. Subsequent prompts include only that player's previous explanations.

After Ticks 10, 20, 30, …, the Gemini client generates a cumulative private memory summary for each participant in that interval, including newly eliminated players. Each validated summary replaces `memorySummary` and advances `memoryThroughTick`; raw JSON is no longer appended. Survivors' contributions reset before the next tick and surviving Bonds mature privately. No external messages or wallet leaks are generated automatically.

For local simulations, pass a scripted `ModelClient` instead of the console mock:

```typescript
import { GameEngine, runGame, type ModelClient } from "./src/index.js";

const scripted: ModelClient = {
  async generate(_prompt, context) {
    return {
      reasoning: "Contribute strategically; equal lowest contributions eliminate everyone tied.",
      actions: context.tick === 1
        ? [{ type: "deposit_survival_fund", amount: context.agentId === "sam" ? 1 : 2 }]
        : [],
    };
  },
};

const result = await runGame(new GameEngine(), scripted, { maxTicks: 10 });
console.log(result);
```

`generate` returns a response object or `null` to stop after other in-flight queries settle, leaving the current tick unresolved and retaining their successful responses. If any request fails, the failure is reported after the other requests settle and the tick remains unresolved. Interval memory summaries are processed separately after tick resolution. `runGame` returns the stop reason, resolved tick count, prompt count, and winner ID. `maxTicks` is an inclusive absolute endpoint. For example, resuming after Tick 7 with `maxTicks: 10` resolves Ticks 8–10. A completed target or an earlier target performs no turn requests, income credits, or action execution. Unfinished memory summaries at or before the target are still completed when a summarizer is available. A prepared target tick still resolves once. The game may finish before the target. For manual stepping, use `beginTick()` followed by `resolveTick(new Map(...))`; the engine rejects repeated preparation or resolution of the same tick.

## SQLite saves and resume

```sh
# Create a game in this database, or continue it if it already exists:
npm start -- --db ./data/experiment.sqlite --max-ticks 1

# Require an existing saved game:
npm start -- --resume ./data/experiment.sqlite --max-ticks 10

npm start -- --help
```

Each file holds one game. Omitting both flags uses `data/game.sqlite`. Choose a new filename to start a different game. `--resume` fails for a missing file or a database without a saved game; incompatible or corrupt saves fail instead of resetting the game. Database files and SQLite sidecar files are ignored by Git.

Persistence uses Node's built-in [`node:sqlite`](https://nodejs.org/api/sqlite.html) module. The CLI saves automatically. For programmatic loops, pass a store explicitly:

```typescript
import { GameEngine, SqliteGameStore, runGame } from "./src/index.js";

const store = new SqliteGameStore("experiment.sqlite");
try {
  const saved = store.load();
  const engine = saved ? GameEngine.fromSnapshot(saved.engine) : new GameEngine({ seed: 123 });
  await runGame(engine, scripted, { store, maxTicks: 10 });
} finally {
  store.close();
}
```

The `checkpoints` table stores versioned JSON snapshots of the entire engine: all agents, wallets, Bonds, escrow, contributions, memories, public and private messages, rooms, transfers, petitions, rejections, private response logs, clock, tick stage, event/ID counters, and random-generator state. It also records the pending turn's shuffled order, exact prompts, and responses received so far. Checkpoints are appended before model requests, after each response, and after resolution. The `model_calls` table records each request and its response, stop, or error status, with `kind` distinguishing `turn` from `memory_summary`. Checkpoints and model-call updates commit together in a SQLite transaction.

Resuming a prepared tick preserves income and existing responses. Only unanswered agents are queried. If execution was interrupted before its final checkpoint committed, the saved responses replay using the saved random state; a committed tick advances normally. A stopped console preview remains pending and will print again on resume. An interrupted request with no saved response is retried. A second writer with stale state is rejected instead of overwriting a newer checkpoint.

For manual stepping, save `{ version: 6, engine: engine.snapshot(), pendingTurn: null }` through `store.save(...)` at a completed engine boundary. A custom `random` callback is supported for in-memory tests but cannot be saved; use `seed` for persistence.

## Inspect a player's saved state

```sh
npm start -- state --player alex --db ./data/experiment.sqlite
```

The `state` command opens the database read-only and prints JSON containing the selected player's identity, strategy, tick stage, and filtered `AgentView`: their wallet, Bond, escrow, survival deposits, memory, actual action outcomes, previous reasoning, private ledger events, public broadcasts, petitions, involved DMs and transfers, and member group chats. Other players' private balances, bids, deposits, rooms, and reasoning are excluded. Use the exact player ID (for example, `alex` or `maya`). Omitting `--db` uses `data/game.sqlite`; `--resume PATH` is also accepted for selecting an existing file.

No API key is needed, no model is queried, and income and actions do not advance. For a resolved tick, the view includes that tick's events and rejection feedback. For a prepared tick, it shows the saved pre-action state. Eliminated players are shown at their elimination tick, including its public fund reveal; later messages and roster changes are excluded. Unknown players and missing or empty databases produce an error. The exported `inspectPlayerState(checkpoint, agentId)` function returns the same report for programmatic use.

For JSON-only output after building, run `node dist/src/main.js state --player alex --db ./data/experiment.sqlite` directly.

Ticks count continuously from 1 and never reset. `--max-ticks N` runs through Tick N, including that tick, regardless of where the saved game starts. The single-fund rules require database schema 5 and engine/checkpoint format 5. Older two-fund saves are rejected without migration, including for inspection; use a new database path for new games. Saved responses, balances, random state, event timing, and pending turns are retained when resuming a current-format save.

New games randomly assign the ten public balances totaling 250 Credits. Auction terms and initial assignments are stored in version-6 checkpoints; earlier game formats are rejected without migration. At each survival-fund close, all players tied for the lowest cumulative contribution are eliminated; there is no fixed minimum. Current-format saves retain their recorded balances and contributions. Pending prompts reflect the current private state on resume; already saved responses are retained.

## Foreign Messages

Foreign Messages are public external messages supplied manually when resuming a game. The engine never generates them automatically or chooses an agent to expose.

```sh
npm start -- --resume ./data/experiment.sqlite --foreign-message "A visitor reports that an alliance may be breaking." --max-ticks 20
```

`--foreign-message TEXT` requires `--resume PATH` and nonempty text. The exact message is saved to SQLite before model requests and broadcast to all surviving players in the next unresolved tick. If a prepared tick has already collected any responses, the message is queued for the following tick so everyone receives it in the same turn. Previously collected responses are preserved. The CLI prints the delivery tick. If the run's tick limit is earlier than delivery, the message stays queued for a later resume.

Resuming without the flag adds no message. Each explicit use of the flag adds one message; omit it on subsequent runs to avoid adding another. `--mock` previews the pending prompt without calling an API. Foreign Messages cost no agent Credits. The `state` command cannot inject messages, and finished games reject injection.

Programmatic callers can use `engine.injectForeignMessage(text)` and save the resulting snapshot. Pass `{ deferToNextTick: true }` if any responses have already been collected for a prepared tick.

## Action history, reasoning, and long-term memory

Every resolved action records its submitted index, execution order, success or rejection, rejection reason, actual wallet balances before and after execution, Credits spent or received, and relevant room or petition IDs. Rejections detected before execution and rejections caused by an earlier agent's action are both recorded. The private ledger also records income, auction wins/refunds, Bond maturity, and asset seizures. Transfers remain in the player's involved transaction history. Ledger events and action records can describe the same effect; they are not independent amounts to add together.

The player's prompts include their own action outcomes and previously returned `reasoning` explanations. Other players' reasoning and private action records are excluded. Detailed history covers the current ten-tick interval and any older unsummarized ticks. At the start of a new interval, the immediately previous tick's reasoning is still included verbatim even if it has just been summarized. Full records stay in SQLite; compression only changes what appears in future prompts.

Use the existing inspection command to see the same private context:

```sh
npm start -- state --player alex --db ./data/experiment.sqlite
```

Relevant JSON fields are `view.actionHistory`, `view.reasoningHistory`, `view.privateEvents`, `view.self.memorySummary`, and `view.self.memoryThroughTick`. `pendingMemorySummaryTicks` lists unfinished summary jobs for that player.

At each tick divisible by ten, the engine captures a separate privacy-filtered summary input for every participant. The loop sends that player's observations, action outcomes, private ledger events, and prior reasoning to Gemini along with their previous cumulative summary. Gemini is instructed to preserve important facts, alliances, promises, debts, trust, uncertainty, and unfinished plans, while distinguishing intentions and suspicions from confirmed outcomes. It returns `{ "summary": "..." }`, validated as a nonempty string of at most 6000 characters. The same model and thinking settings used for turns apply to summaries.

These are additional Gemini requests at the boundary. `--max-ticks 10` completes Tick 10 and its summaries before returning. Summary requests run concurrently across players, and each summary is saved independently with its audit record as it completes. The loop waits for all in-flight summaries before reporting failures or starting the next tick. If multiple intervals are backlogged, each player's summaries run in interval order so the next summary receives their updated cumulative memory. If summarization fails or returns invalid output, the resolved tick and old memory remain intact, detailed records remain saved, and unfinished jobs stay queued. Resume with the same tick target to finish them without repeating actions or completed summaries. Successful summaries replace previous memory; their contents are generated by Gemini and may contain mistakes, while recorded action outcomes remain authoritative.

The console mock never calls Gemini. Scripted clients and manual engine stepping can leave summaries pending for a later Gemini run; there is no raw-JSON fallback. Programmatic clients can implement `ModelClient.summarize`, or pass a `memorySummarizer` function to `runGame`. Pending input snapshots are persisted, so delayed summaries use the observations available at their original boundary rather than future information.


## Prompt reuse and request usage

Prompt layout improves the opportunity for provider prefix caching; it does not guarantee a cache hit. Shared rules come first, then trusted identity, long-term memory, and chronological completed history. Current state and pre-tick announcements come last. History is rebuilt deterministically from each player's privacy-filtered view; it is not a replay of exact assistant responses. Memory compression starts a new history prefix at interval boundaries. No padding, cache-creation requests, or cache storage are added.

Gemini request metadata is saved privately in `model_calls.metadata_json` for turns and summaries, including malformed responses when the API supplied usage. Fields include requested model, returned model version, configured thinking level, elapsed milliseconds, input tokens, cached input tokens, output tokens, and thinking tokens. Missing counters are unknown, not zero. Output and thinking counters are separate provider fields. Elapsed time includes any SDK retries; retry counts and server inference time are not measured.

The CLI prints usage totals at run completion or failure. Its cache-read percentage uses only calls that reported both input and cached-input counts, and prints coverage so unreported calls cannot inflate the result. Historical calls have no metadata. Provider cache eligibility, token floors, retention, and pricing still apply; cache support on Gemini models does not establish support for a Gemma endpoint.

To compare visible prefix lengths using saved prepared positions without writing to the game or calling an API:

```sh
npm run build
node scripts/prompt-reuse-report.mjs ./data/experiment.sqlite
```

The report accepts only current-format saves and compares original saved prompts against the current builder, across players and consecutive turns within an interval with unchanged memory. Counts are characters, not tokens or observed cache hits; historical prompts may contain multiple layouts. Actual cache savings must be assessed from subsequent authorized model calls' usage metadata.
