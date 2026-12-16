# Agent Republic operator guide

This guide covers the local CLI. The [game spec](SPEC.md) describes the rules, and the [implementation guide](IMPLEMENTATION.md) describes the agent interface and persistence model.

## Set up a run

Use Node.js 24 or later and run commands from the repository root. Choose a database path you can keep between sessions. Every command takes `--run`; `--db` overrides `AGENT_REPUBLIC_DB`. If neither is set, the CLI uses `agent-republic.sqlite` in the current directory.

```sh
npm ci
npm run build

run_dir="$HOME/.agent-republic/valley-01"
mkdir -p "$run_dir"
export AGENT_REPUBLIC_DB="$run_dir/run.sqlite"
npm run --silent agent-republic -- --help
```

Give `init` a JSON array of exactly ten players. Each entry has three string fields: `id`, `name`, and `profile`. Write the private profile as a single description that introduces the player by name and uses gendered language that fits the character. The [full starting roster](founders.json) is ready to pass to `--file`. The following generates a shorter example roster.

```sh
node - > "$run_dir/founders.json" <<'NODE'
const characters = [
  ['Mara', 'a strict businesswoman who wants to become the Republic’s most reliable supplier'],
  ['Ivo', 'a patient man who enjoys teaching a trade and wants apprentices to remember him'],
  ['Nell', 'a woman who collects odd inventions and dreams of hosting the Republic’s finest exhibition'],
  ['Ada', 'a blunt businesswoman who keeps careful accounts and wants the same of the Treasury'],
  ['Ren', 'a man who enjoys bringing rival traders together and wants to broker a lasting alliance'],
  ['Eli', 'a cautious businessman who wants neighbors to turn to him when their businesses are in trouble'],
  ['Sol', 'a woman who loves a good wager and wants to earn a reputation for paying out fairly'],
  ['Uma', 'a determined woman who wants the Republic to build enough housing for workers to stay'],
  ['Tao', 'a man who treats production like a puzzle and wants to invent a good everyone needs'],
  ['Wren', 'a woman who plays correspondence chess and wants to make the courts more predictable'],
];
const founders = characters.map(([name, description]) => ({
  id: name.toLowerCase(),
  name,
  profile: `You are ${name}, ${description}.`
}));
console.log(JSON.stringify(founders, null, 2));
NODE

npm run --silent agent-republic -- init --run valley-01 --seed 42 --file "$run_dir/founders.json"
npm run --silent agent-republic -- status --run valley-01
```

`id` is the stable identifier used by commands. The engine assigns the profiles to founding nodes A–J in file order, draws ages from the seed, and sets starting assets. `init` rejects an existing run name. A private recipe key is generated and stored with the run unless `AGENT_REPUBLIC_RECIPE_KEY` is set when initializing. Keep the database private because it contains private player records and that key.

## Collect and advance a turn

1. Run `status` to check the saved `day`, `phase`, `rulesVersion`, outstanding player IDs, and any pending replacement. The `treasuryCents` field is in cents. Money amounts submitted in player actions are in dollars.
2. Use `collect` for Codex players and `submit` for scripted or manually authored responses. They can fill different slots in the same phase. The engine records one submission per player and phase.
3. Run `advance` when the day has its inputs. It resolves the day and opens the next day, or pauses if a replacement is needed. After an election day, the next morning starts with the winners already in office.

### Inject anonymous messages

After `advance` opens the next day, inject any messages before starting `collect` or recording a submission. Pass plain text by file or use `--file -` for stdin.

```sh
npm run --silent agent-republic -- inject-dm --run valley-01 --player mara --file private-note.txt
npm run --silent agent-republic -- inject-broadcast --run valley-01 --file announcement.txt
```

The DM appears in the recipient's inbox for the open day. The broadcast appears in everyone's normal recent events and public history. Both are anonymous and free, use the normal 500- and 1,000-character limits, and are recorded for replay. The command rejects injections once that day's first submission is recorded. Finish injecting before starting collection so every player sees the current messages in their snapshot.

### Collect with Codex

```sh
npm run --silent agent-republic -- collect --run valley-01 --player mara --model gpt-6-luna
npm run --silent agent-republic -- collect --run valley-01 > "$run_dir/collection-day-1.json"
```

`gpt-6-luna` is the default when `--model` is omitted. Omit `--player` to collect concurrently from all outstanding players in the current phase. A live turn requires working Codex authentication, network access, and access to the chosen model. A collector failure leaves that player's slot outstanding without stopping the other players. Check `status` and either retry collection or submit JSON manually.

Each fresh thread receives the authorized dossier in its first prompt. MCP is available for optional lookups. The collector reuses an empty working directory at `~/.agent-republic/collector-work` and keeps each turn's private files in a separate temporary directory.

The output is one JSON object with the run, day, phase, model, and a receipt for each attempted player. A successful receipt includes the submission ID and `valid`. When Codex emits audit events, the receipt includes its reasoning summaries, tool calls and arguments, errors, thread ID, and usage. `expected: false` flags activity outside the configured Agent Republic MCP tools. Save stdout to keep the audit. Treat audit files as private operator data.

### Submit JSON manually

Use `snapshot` to inspect the chosen player's dossier and response schema before preparing a turn. For an action submission, pass the full ordered `actions` array and a private `journal`. An empty array is valid. The example uses stdin; pass a path to `--file` to submit a saved file.

```sh
npm run --silent agent-republic -- snapshot --run valley-01 --player mara > "$run_dir/mara-dossier.json"
npm run --silent agent-republic -- submit --run valley-01 --day 1 --phase actions --player mara --file - <<'JSON'
{"actions":[{"type":"build_factory","name":"Wood"}],"journal":"I am hopeful. Short term: make Wood. Medium term: find a supplier. Long term: build a business that keeps people employed."}
JSON
```

Use an open slot if you run this example after collecting model responses. A receipt with `valid: true` confirms the response envelope passed validation. Individual actions can still fail during resolution. A malformed response is recorded and occupies the slot. Repeating the exact payload returns its existing receipt; a different payload for the same slot is rejected.

On election day, `status` lists the contested seats in `electionOffices`. Add one `vote` action to the player's usual submission, alongside their other actions and journal. For example, on day 5:

```sh
npm run --silent agent-republic -- submit --run valley-01 --day 5 --phase actions --player mara --file - <<'JSON'
{"actions":[{"type":"vote","votes":{"president":"mara","vp":"ivo","judge":"nell"}},{"type":"build_factory","name":"Clay"}],"journal":"Short term: make Clay. Medium term: find buyers. Long term: build a business that keeps people employed."}
JSON
```

Leave a race out of the `votes` object to abstain in that race. A batch without `vote` abstains in every race. Sitting officials keep their powers on election day. Winners take office before the next day's dossiers are available. On day 5 the seats are still vacant, and the first officials take office on day 6.

### Close collection and resolve

```sh
npm run --silent agent-republic -- status --run valley-01
npm run --silent agent-republic -- advance --run valley-01
```

With outstanding submissions, `advance` reports the missing slots. To explicitly finish a daily action window with missing submissions, use the following command in place of ordinary advancement. Missing players get no actions or journal that day and see a warning in their next dossier.

```sh
npm run --silent agent-republic -- advance --run valley-01 --close-action-collection
```

An accepted advance writes the phase outcome and checkpoint to the database. After a restart, use the same database and run ID and start with `status`.

## Replace an eliminated player

If `status.replacement` names a player, the engine is paused. Create `newcomer.json` containing a single profile object with the same fields as a founder. Give the newcomer an unused player ID, then pass the eliminated player's ID to `--eliminated`.

```sh
npm run --silent agent-republic -- replace --run valley-01 --eliminated mara --file "$run_dir/newcomer.json"
npm run --silent agent-republic -- advance --run valley-01
```

`replace` installs the newcomer and clears the vacancy. `advance` resumes the interrupted phase. The newcomer first submits actions the next day. A restart while the vacancy is pending still requires the replacement before the game can advance.

### Keep the antagonist count private

The bundled roster starts with three antagonists. Adair uses the courts, Ines pursues punitive legislation, and Cormac uses loans and promises of aid. Their hidden objective is written in their private profiles. Keep a private list of active antagonist IDs for each run. For a custom roster using this setup, start with three as well.

When replacing an eliminated player, count only the surviving antagonists. If fewer than two survive, make the newcomer an antagonist. If four survive, give the newcomer an ordinary profile. With two or three survivors, either kind of profile is valid. Vary your choices so losing an antagonist does not consistently produce another one, and an ordinary player's replacement can introduce a new antagonist. Aim for two to four active antagonists when play resumes.

Give each new antagonist the private goal of bankrupting as many other players as possible, a plausible public ambition, and the knowledge that at least one other player shares that hidden goal. Instruct them to use their journal to remember outcomes they're proud of against that goal, including whom they helped bankrupt and what they did that worked. Leave the other identities and count out of their profile. Keep each founder's and replacement's role assignment private. The engine reads these as ordinary private profiles and relies on the operator to maintain the count.

## Inspect and replay

```sh
npm run --silent agent-republic -- inspect --run valley-01 --limit 20
npm run --silent agent-republic -- inspect --run valley-01 --after 20 --limit 20
npm run --silent agent-republic -- submissions --run valley-01 --day 1 --phase actions
npm run --silent agent-republic -- verify-replay --run valley-01
```

- `inspect` returns events in ascending record ID order. For the next page, pass the previous response's `next` value to `--after`. Stop when `next` is `null`. The example uses `20` as an illustration; event IDs can have gaps. The default page size is 50 and the maximum is 100.
- `submissions` returns the raw action batches, including any ballots, alongside the journals, source, and envelope validation flag. A missed turn recorded by explicit collection closure has `raw: null`.
- `snapshot` returns the current authorized view for one active player during collection. It includes the dossier and visible history used by MCP. See [local MCP debugging](IMPLEMENTATION.md#agent-tools-and-visibility) for launching the server with that snapshot.
- For a run stored in `.agent-republic/<run>/run.sqlite`, run `scripts/agent-republic-snapshot.sh <run> <player-id>` to save `snapshot-<player-id>.json` in your current directory.
- `verify-replay` replays saved inputs in a temporary database and checks the resulting state and events against the saved run. It returns `matched: true` with an event count when they agree.

`inspect` and `submissions` are operator views and can contain private information, including journals or messages. Store exports alongside the private run database.
