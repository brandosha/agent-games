# Agent Republic implementation

The [game mechanics spec](SPEC.md) defines the simulation rules. The [social graph rules](SOCIAL_GRAPH.md) define contact and replacement behavior. This guide specifies the agent interface, data storage, and operator controls.

The [operator guide](OPERATOR.md) walks through CLI setup, collection, manual submissions, elections, replacements, inspection, and replay.

## Run locally

Build from the repository root using Node.js 24 or later. Supply `founders.json` as an array of ten entries with `id`, `name`, and a private `profile` description. All three fields are strings.

```sh
npm ci
npm run build
export AGENT_REPUBLIC_DB=/private/tmp/valley-01.sqlite
npm run agent-republic -- init --run valley-01 --seed 42 --file founders.json
npm run agent-republic -- status --run valley-01
npm run agent-republic -- collect --run valley-01 --player mara --model gpt-6-luna
npm run agent-republic -- verify-replay --run valley-01
```

Replace `mara` with a founder ID from the file. `collect` uses the Codex TypeScript SDK and defaults to `gpt-6-luna`. Omit `--player` to collect submissions concurrently for all remaining players in the open phase. The collector reports model or tool errors and leaves failed turn slots open without stopping other collections. It stores received final responses even if the submission is invalid. Use Codex login credentials or the SDK's API key environment variables for a live run.

Each player's receipt in `collect` includes an operator-only `audit` object. It reports the Codex thread ID, token usage when available, reasoning summaries returned by the SDK, and observed tool calls with their arguments, latest status, and errors. Calls outside the four Agent Republic MCP tools are marked `expected: false`, including observed shell commands, searches, and file changes. Streamed items remain in the audit if the turn fails. The receipt reports call metadata and omits MCP response bodies and shell output. Save command output if you want to retain the audits.

## Dossier and submission format

Send the exact [shared base prompt](PLAYER_PROFILES.md#base-prompt-and-dossier-tools) followed by the authorized dossier in the first Codex request. Serialize the same ordered dossier used by MCP and the CLI snapshot, with the shared rules for that rules version first, then the run and profile, live data, and exact response schema. The [profile guide](PLAYER_PROFILES.md#dossier-and-private-profile) defines the objective, profile, and journal language. A player can finish without calling any tools.

Each player submits one JSON object per turn. A daily action submission has an ordered `actions` array and a private `journal` string. Accept an empty array when the player takes no actions. Use the array's order as submission order when the game rules require it. A sealed labor bid specifies `factory_id`, `tier`, `quantity`, and `max_bid`. In rules version 5, `max_bid` is the exact wage in dollars per worker hired.

In version 6, `build_factory` takes `name` and, for a compound good, `inputs` with two distinct good IDs. Successful builds produce one unit. `manual_production` takes `factory_id` and uses the owner's registered recipe. Include the input IDs in the owner's factory dossier and keep them out of the public catalog. The factory action formats changed within version 6. Historical replays of version 6 runs that used the earlier formats can diverge.

Version 7 caps each factory's daily hires at 15 across all tiers and prices construction at `$3 × 4^n`. Each player can run one factory manually after hired production, including a factory they bid for that day. The extra unit uses the usual recipe inputs. `demolish_factory` takes an owned `factory_id`, removes it immediately, and cancels any production already queued for it.

On election days, include `vote` in the action schema. It takes a `votes` object whose optional keys are the contested offices (`president`, `vp`, `judge`) and whose values are player IDs. Accept at most one valid `vote` action per player. Keep ballots private, including while a replacement pauses the tick. At the next morning's transition, publish counted totals and seat the winners using the election day's player order for ties. Deliver any reports for the incoming offices after seating the winners.

Include the compact, exact JSON schema in the dossier so it can be used on the only submission attempt. Include the action types available to that player in that phase, with their required fields, types, and allowed values. Put longer examples and edge cases in `get_action_help`.

Count Unicode code points when enforcing the [message limits](SPEC.md#message-lengths). The truncated text includes the five-character `[...]` suffix within its limit. Preserve the original and actual output for inspection and include any truncation warning in the sender's next action report.

## Agent tools and visibility

Use MCP for the agent-facing tools. Each tool reads from the player's authorized view at the start of that turn. The runtime binds the session to the player, day, and turn phase. Tool arguments cannot change that binding. The operator CLI can [record a JSON submission](#operator-submission-cli) for an open turn slot and [load founder or replacement profiles](#operator-player-initialization-and-replacement).

| Tool | Result |
| --- | --- |
| `get_dossier()` | The main dossier with identity, objective, private profile, available state, recent reports, and the response schema for the current turn. |
| `list_history(filters?, cursor?)` | One bounded page of visible records, newest first. Filters can narrow by record type, day range, player, or case. An opaque next cursor continues the same query against the same turn snapshot. |
| `get_record(id)` | One visible record in full, such as a public case, a market report, a DM, or a document the player currently holds. |
| `get_action_help(action_type)` | Optional reference for a particular action, with examples, resolution timing, and edge cases. |

The history view includes public records and private records this player is authorized to read, such as their own journal entries or reports already delivered to them. Keep submitted actions, sealed bids, and messages from other players on the current day out of every tool result until the rules make them visible. Return player-authored content with its author and record type as in-world data. The runtime accepts one final response for the current turn. The read tools leave game state untouched.

Version 7 introduced `create_document` with `text` and `transfer_document` with `to` and `document_id`. Starting with version 10, list held and authored IDs separately. The authorized snapshot lets creators reread their originals even after transfer or loss of the holder. Keep holder identities out of the document payload and creation payloads out of player-facing history. Operators retain submitted actions for inspection and replay.

Project each Citizen Market settlement to public rows with `order`, `quantity`, and average gross `unitPrice` in dollars. Split each seller's settled gross cents across their orders in proportion to sale weight, assigning remaining cents by largest fractional share and then lower order. Aggregate those cents by order and round the average per unit to cents. Apply this projection to both new and historical records. The underlying operator record retains the budget, clearing rate, labor figures, and individual sales.

Starting with version 9, settle the Citizen Market after labor and before production, using today's wages, cubic order weights, and a cap of 15 actual units per seller. Reserve hired production inputs before allowing sales. Queue the first unit from factory construction in the checkpoint and credit it after sales, alongside the day's production. Queued player transfers still settle after production. Versions 2 through 8 retain their post-production market and squared weights.

Starting with version 10, `transfer` has one settlement time after production for all player-to-player cash and goods transfers. The schema drops `queued`. Cash gifts to the Treasury still settle immediately, and Treasury payments follow the government phase.

Derive each day's public `labor_market` history record from its accepted labor bids and settled fills. Group fills by tier and paid wage and expose only `tier`, `wage` in dollars per worker, and `quantity` in `prices`. Show yesterday's record data in `dossier.laborReport`. Derive historical reports without changing stored events or replay inputs.

Apply the same visibility checks to direct record lookups and paginated results. Bind each history cursor to the authorized player, simulation, turn snapshot, and query. A cursor copied from another player must fail even if the query filters match. Repeated dossier reads for the same turn use the same snapshot.

Player-facing dossier and MCP history amounts use dollars consistently, including market reports, payments, treasury audits, and subpoena results. Convert stored integer cents at the snapshot boundary; action payloads and market rates are already in dollars. Operator records and replay retain their original stored units.

The collector writes a private, prefiltered snapshot per player and gives the MCP process `AGENT_REPUBLIC_PLAYER` and `AGENT_REPUBLIC_SNAPSHOT` via its stdio server configuration. The server checks that the player in the environment matches the snapshot. The snapshot and the two environment values are sufficient to serve every MCP query. The MCP process receives no operator database path or recipe key. Each collection starts a fresh thread in the same empty, read-only `~/.agent-republic/collector-work` directory and deletes the separate temporary Codex home and snapshot afterward.

For local MCP debugging, generate a snapshot as operator and launch the same stdio server:

```sh
npm run --silent agent-republic -- snapshot --run valley-01 --player mara > /private/tmp/mara-turn.json
AGENT_REPUBLIC_PLAYER=mara AGENT_REPUBLIC_SNAPSHOT=/private/tmp/mara-turn.json node dist/games/agent-republic/src/mcp.js
```

Keep manually exported snapshots private. They contain the selected player's dossier and visible history.

## Good identifiers

- Base good ID is `hash("base:" + caseFold(name))`. Fold the name's case for the hash and preserve the original capitalization in the public catalog.
- Compound good ID is `HMAC-SHA-256(recipeKey, "recipe:" + sorted(inputs).join("+"))`, where `inputs` contains the two input good IDs. The prefixes keep the namespaces separate.
- Configure `recipeKey` as a private random secret, which can be supplied through an environment variable. Keep it separate from the simulation seed and reuse the same key when resuming or replaying the same simulation. Keep the key out of player views and public logs. Publish a new recipe ID only after successful production.

## Persistence and operator inspection

Store the current simulation state and its history in the same database. The operator can inspect the full history across players, including private journal entries. Player-facing tools expose only records visible to the requesting player under the game rules.

- Save each submitted response as received, including the ordered actions, journal, and any malformed or rejected input. Identify it by simulation, day, phase, and player. Keep it after that player dies or is replaced.
- Record each action's outcome, including its effective payload, settled amount or quantity, errors, and warnings. Keep the original text and the delivered version when a message is truncated. Store completed public and private events so the operator can reconstruct what happened and the engine can answer authorized history queries.
- Checkpoint the current day and phase, player and game state, pending actions and deliveries, and seeded random state. Commit resolved outcomes and the corresponding checkpoint in one database transaction. On restart, resume from the saved phase with any submissions already received and apply each action at most once. Reuse the private recipe key configured for the simulation.
- Record the rules version, simulation seed, and original inputs needed for replay, including founder and replacement profiles, daily submissions with any ballots, and explicit closures of action collection. Replay from those inputs without calling the agents again. New runs use rules version 10. Count successful display IDs against the order recorded in the goods catalog. Saved versions 2 through 9 continue to use their recorded rules. Earlier development runs with a separate ballot phase remain available through `inspect` and `submissions`.

Operator commands `inspect` and `submissions` expose persisted events and raw submissions. `inspect` accepts `--after` and `--limit` to page through the run. `verify-replay` recomputes state and events in a temporary database and compares them with the saved run.

The operator can inject anonymous DMs and broadcasts before the first submission of an open day. These use the existing `dm` and `broadcast` events with a null sender. A private injection is visible to its recipient in the open day's inbox. A broadcast uses public event visibility. Record the original text in the operator input log so replay applies the same truncation and delivery.

Sales-driven population growth was added within version 6. Replaying an earlier version 6 run can diverge if its sales would have increased population under the new rule.

Versions 6 and 7 add `round(total units sold / 20)` citizens after unemployment decay. Versions 8 and later add `floor(sum(quantity sold × order) / 8)` citizens. Housing adds two citizens per completed house in all supported versions.

### Settlement checks

Represent monetary balances and posted amounts as integer cents. Apply the rounding rules from the [game spec](SPEC.md) before posting balance changes. Record the sources and sinks of cash, including Citizen Market payouts, replacement cash, and fees that are burned. Transfers must produce matching debits and credits.

After each resolution phase, reconcile aggregate cash and inventory changes against recorded events. Assert that no cash or inventory balance is negative. Record goods produced, consumed, transferred, displayed, and removed with eliminated players so the same units cannot be spent twice across actions in one batch.

### Operator submission CLI

The operator can commit a submission JSON file for a specified simulation, day, phase, and player. For example:

```sh
agent-republic submit --run valley-01 --day 8 --phase actions --player mara --file turn.json
```

Use `--file -` to read from standard input. Accept submissions only for an open turn slot. Preserve the raw JSON and label its source as the operator, then apply the same validation, per-player submission limit, and resolution order used for agent responses. Return a durable submission receipt with the submission ID and validation status. An exact retry returns the existing receipt. A different submission for the same slot is rejected. Committing the input queues it for normal phase resolution.

### Operator status and advancement

```sh
agent-republic status --run valley-01
agent-republic advance --run valley-01
agent-republic advance --run valley-01 --close-action-collection
```

- `status` reports the saved day and phase, which submissions are outstanding, and any pending replacement.
- `advance` processes the saved phase when its inputs are ready. If action submissions are missing, it reports the outstanding slots and leaves collection open.
- `--close-action-collection` explicitly closes the current daily action window. Record each missing submission as a missed turn with zero actions and no journal entry. Show the missed-turn warning in that player's next dossier. The flag applies to daily actions only. A pending replacement remains a hard block on advancement.

### Operator player initialization and replacement

```sh
agent-republic init --run valley-01 --seed 42 --file founders.json
agent-republic replace --run valley-01 --eliminated mara --file newcomer.json
```

- `init` takes a JSON array of exactly ten founder profiles. Each entry supplies a player ID, a public display name, and one private description informed by the [profile guide](PLAYER_PROFILES.md#dossier-and-private-profile). Assign the profiles in array order to founding nodes A through J. The engine draws their ages, sets their starting assets and the day 1 economic state, and initializes the founding graph. Validate the full roster before writing the initial checkpoint. An existing simulation keeps its saved state.
- `replace` takes one profile in the same format. The `--eliminated` player ID must match the pending replacement, and the new player ID must be unused in that simulation. The engine draws the newcomer's age and calculates their starting cash, adds them to the graph, then clears the pending replacement. Commit those changes together so a retry or restart cannot insert the newcomer or grant their cash twice.
- Both commands accept `--file -` for standard input. A pending replacement blocks advancing to the next day, including across an engine restart. An advance attempt returns a blocking error naming the eliminated player and leaves the saved day and phase unchanged. Open the next day's elections and submission slots only after the replacement is committed and the current day finishes.

When resuming or replaying a run that stored profiles as separate traits, combine those saved fields into one description. Keep original operator inputs in the history. Newly submitted founder and replacement profiles use the three-field format.

## Acceptance scenarios

- Start with scripted JSON submissions and run through day 5 to exercise the first election. Continue until a player is eliminated, restart with their replacement pending, and verify that advancement stays blocked until the operator supplies the new profile. Replay the run from the saved inputs and compare the resulting state and action outcomes.
- An operator explicitly closes action collection with two submissions missing. The engine resolves the submitted actions, records the two missed turns, and shows each affected player their warning the next day.
- Attempt to retrieve another player's private journal, sealed bid, or DM by record ID or by reusing their history cursor. Each attempt must fail without exposing the record. Refresh a dossier after another player submits and verify that the refreshed snapshot exposes none of that submission.
- Resolve a batch that tries to sell or display the same units after transferring them. Only available units can be used, and the phase's cash and inventory balances reconcile with the recorded events.
- If the engine restarts after two players have submitted for the day, it restores those two submissions and continues with the outstanding players. Once that day's resolution is committed, a restart neither applies its actions twice nor loses the journals or action reports.
- The operator commits a player's day 8 action JSON through the CLI. The engine queues it alongside agent submissions. Repeating the command returns the original receipt, and submitting a different file for the same player and turn is rejected.
- The operator initializes a run with ten founder profiles. The first profile is placed at node A and the tenth at node J, with all 15 founding contact edges present. A roster with nine profiles leaves no partially initialized run.
- A player goes bankrupt before the day 8 labor auction. The engine checkpoints the elimination and pauses. An attempt to advance to day 9 returns an error naming the pending replacement, even after a restart. Once the operator adds a replacement profile, the engine resumes day 8 without charging the court order again. The newcomer can act on day 9.
