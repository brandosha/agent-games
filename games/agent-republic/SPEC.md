# Agent Republic

See the [implementation guide](IMPLEMENTATION.md) for the agent interface, database, and operator commands.

## Simulation model

Players run businesses, trade privately, hire labor, sell goods to citizens, and exercise government powers through the President, Vice President (VP), and Judge. Citizen population determines labor supply and the base Citizen Market budget. Wages paid each day increase that day's market budget. Housing affects the following day's labor supply, and player deaths remove productive assets at the end of the day.

Use one tick per day. The simulation runs indefinitely with no win condition. Track citizen population separately from the active player roster. Carry player cash, inventory, factories, contacts, officeholders, impeachment motions, open cases, pending court actions, legislation, Treasury balance, and pending private reports across days. Keep dated player transfer records for subpoenas. Represent money in dollars in player-facing reports.

The ten founding players each start with $100 and no goods. The opening citizen population is 100, the Treasury starts at $0, and the initial sales tax rate is 0%. Round monetary amounts to the nearest cent when posting them to a balance, with the Citizen Market payout rule below.

Every player's age and factory count are public.

A player transfer moves goods or cash unilaterally from one player to another. Players can submit any number of transfers per day. Players can negotiate an exchange over DM, but each party submits their own transfer. Each transfer settles independently, without checking whether the other party fulfilled their side. Any player can also transfer their own cash to the Treasury. Debit the player's cash and credit the Treasury during phase 1, with no contact requirement. Outbound Treasury transfers follow the government resolution rules.

## Communication and social contacts

The [social graph rules](SOCIAL_GRAPH.md) define the public founding graph, replacement, communication, and introductions.

- Players can send one free DM per eligible recipient per day. Contacts can DM each other, and sitting officials can also DM other sitting officials. DMs arrive in the recipient's inbox at the start of the next day. Player-to-player cash and goods transfers require a contact edge. Check contact eligibility at submission and again at settlement for queued transfers.
- Each player can make one public broadcast per day for `max($3, 0.005 × private money supply)`. Free public declarations linked to a lawsuit follow the court rules.
- Each player can sponsor one successful introduction per day for `0.02 × private money supply`. Introductions create a permanent contact between two of the sponsor's own contacts and enforce the five-contact cap on both recipients.
- Private money supply is the sum of active players' cash balances immediately before the action, excluding the Treasury. Deduct and burn each broadcast and introduction fee.

### Message lengths

| Message | Maximum characters |
| --- | ---: |
| Direct message | 500 |
| Public broadcast | 1,000 |
| Public court declaration | 1,500 |

When text exceeds its limit, keep the prefix that fits and append `[...]`, including the five-character marker in the limit. Deliver or publish the truncated text if the action otherwise succeeds. Tell the sender in their next dossier that it was truncated, give the original character count and the limit, and show the text that was sent or published.

## Goods catalog and inventory

The engine maintains a catalog keyed by hashed good ID. Each entry stores the good's canonical name, tier, and order. Every player can see the complete list of entries, including goods with zero units currently in circulation. Player inventories record quantities by good ID and resolve names, tiers, and orders through the catalog. The engine can calculate the quantity in circulation for each good by summing those inventories. The public catalog exposes the listed good metadata and keeps input recipes private.

## Displays and status

- Once per day in phase 1, a player can choose one good ID from their inventory and display any positive whole quantity they hold. The display costs `$1 × order × quantity` and adds `order × quantity` status points. Require both the goods and the cash for the full display. On success, burn the fee and remove the displayed units from inventory permanently. Displayed units leave circulation and cannot be retrieved, sold, or transferred.
- Publish each display with the player, day, good name and ID, and quantity. All players see a prominent list of every display from the previous day and a public leaderboard ranked by cumulative status points.
- On death or bankruptcy, keep the eliminated player's displays and status as a memorial. The player stays on the leaderboard under their original identity. Newcomers start with zero status points and do not inherit the memorial.

## Daily tick

### 1. Information and action submission

- At the start of each day, shuffle the active players once using the simulation's seeded random number generator. Use that order to process player actions within each applicable step and to break ties between players when no more specific rule applies. A player earlier in the order has priority. Use the same order throughout the day.
- On election days, include the contested offices in the daily dossier. Players can include one ballot in their daily action batch. Sitting officials retain their powers that day unless they leave office under the ordinary rules.
- Show all players yesterday's displays and deliver yesterday's DMs to their recipients. Deliver yesterday's itemized Treasury transfer audit privately to the sitting VP. Deliver any subpoena results due today privately to the sitting Judge.
- Each player submits one ordered batch of daily actions and a private journal entry after receiving the day's information. They may submit a journal with no actions. Collect the submissions simultaneously. Players cannot revise a submission or respond to another player's submission that day. Resolve the submitted actions in the phase order below, using the daily player order and the order of actions within each submission where applicable.
- Record validation errors and resolution warnings for the individual actions they affect. Reject invalid actions and continue processing the remaining actions under the normal rules. In the player's next daily prompt and dossier, show a private action report that identifies each affected action, explains what happened, and states whether it was rejected or processed with a change.
- Players send DMs, make public broadcasts, and submit player transfers and contact introductions. They can transfer goods already on hand in this phase or queue transfers that rely on today's production for settlement in phase 4. Players also display goods from inventory, build or duplicate factories, file lawsuits, and publish declarations in cases where they are a party. Ill players can pay to recover.
- Each player can either queue manual production or submit factory labor bids for the day. The first valid production submission sets that day's choice. Reject later submissions of the other kind. A sealed labor bid names a factory, its tier, the number of workers requested, and the maximum price per worker. The bid's tier must match the factory's tier. Each factory can submit one labor bid per day. Keep its first valid submission and reject any additional submissions for that factory that day. Players can submit any number of sale commitments, including goods they expect to produce or receive before the Citizen Market clears. Other players' sealed submissions stay private.
- The President submits outbound Treasury transfers, house builds, and bill signatures. The VP proposes bills and can set the sales tax rate directly. The Judge can file lawsuits personally or on behalf of the Republic, announce rulings, issue payment orders, close cases, cancel pending court actions, and issue up to one subpoena per day for an open case. Players can submit impeachment proposals and ratifying votes. Any sitting officer can submit a resignation.
- Use the day's opening citizen population to calculate each tier's base labor supply and the base Citizen Market budget. The population changes in phase 6 feed into the next day's opening population.

#### Private journal

In the daily journal entry, the player describes how they feel and records short-term plans for the next few days, medium-term goals for the coming weeks, and long-term ambitions for their lifetime and legacy. Store the entry under the player's identity and submission day. Include yesterday's entry in that same player's next daily dossier and prompt so a fresh agent instance can continue from it. Show it alongside the action report so the player can reconcile their plans with what actually happened after submission. Among players, only the author can read the journal. A replacement player never inherits it.

### 2. Government and court resolution

1. Process resignations, impeachment proposals, and ratifying votes. Vacate an officer's seat immediately when their resignation is processed or an impeachment reaches the required support. Only sitting officials can exercise their office's powers.
2. Record bills proposed by the VP. A bill takes effect immediately when the President signs it. Publish every signed bill for all players to see. The VP may also change the sales tax rate directly. The new rate takes effect immediately and applies to today's Citizen Market.
3. Process Treasury payments in queue order, including transfers and house builds. Reject an entire queued payment if the Treasury cannot cover it when reached, and continue to the next payment. For a successful transfer, debit the Treasury and credit the recipient. For a successful house build, burn $20 per house from the Treasury and record the houses for phase 6. For these outflows, publish only the funded house count and total settled Treasury outflow.
4. Apply case closures immediately, then enforce court rulings still due today before the labor auction, including any fines and damages. Record new rulings and cancellations under the rules below.

#### Official action limits

- The President can submit one Treasury transfer per eligible recipient per day. Any active player is an eligible recipient regardless of the President's contacts. The first valid submission uses that recipient's allowance even if the payment later bounces.
- For every other action performed in an official capacity, each officeholder can submit one action of each type per day. For example, the President can submit one house-build order and sign one bill, and the VP can propose one bill and set the sales tax once. The same per-type limit applies to the Judge's official actions and to impeachment actions taken in an official capacity. Resolving a previously submitted action does not use a new daily allowance.
- Actions an officeholder takes as a player, such as filing a personal lawsuit or sending a player transfer, use the same rules as other players.

### 3. Tiered labor auction

Calculate labor supply from opening citizen population `P` before considering bids. Use a uniform-price sealed-bid auction at each tier. For tier `t ≥ 1`:

- Base supply is `floor(P × 2^(-t))`.
- The reserve wage is `$0.10 × 2^t` per unit.

The employable population is the sum of base supply across all tiers with a positive supply. Clear those tiers from highest to lowest, even when a tier receives no bids. Each tier can award only its own base supply. Workers unallocated in a tier count as unemployed for the day. Bids above the highest supplied tier receive no workers and do not affect supply. If no tier has positive supply, no workers are employed or counted as unemployed.

Start with wallet balances after phase 2 and settle each tier before proceeding to the next. Within each tier, reject bids below the reserve and rank the remaining bids by descending maximum price. For equal maximum prices, give priority to the bidder earlier in the day's seeded player order. When the same player submits multiple bids at the same maximum price, evaluate those bids in submission order. When a bid is reached, reject it if the bidder's available cash is less than `requested quantity × max_bid`. Available cash excludes holds from earlier provisional fills in the same tier and reflects the wages already paid in higher tiers.

For each affordable bid, count its full requested quantity toward eligible demand. Provisionally fill as much of it as the remaining tier supply allows and hold `filled quantity × max_bid` against the wallet. Continue evaluating affordability after supply runs out so only affordable demand contributes to pricing. When eligible demand exceeds supply and some labor is awarded, all winners in the tier pay the lowest winning maximum bid. When eligible demand is at or below supply, winners pay the reserve. At settlement, debit `filled quantity × clearing price` and release the tier's holds. Sum all settled wages across tiers as `Total Labor Spent`.

### 4. Production

- Run factories in the order their bids were filled in phase 3, from highest tier to lowest. A factory can produce one unit of its configured good per worker awarded to its labor order. A tier-1 factory uses no materials. For a compound good, each unit produced consumes one unit of each of the two recipe inputs from the owner's inventory. Actual output is limited by the awarded worker count and the inputs on hand when the factory runs. Add the output to the owner's inventory. Wages are still paid for all awarded workers if materials run short. Every recipe input has a lower tier than the finished good, so any factory making that input runs later in the day.
- A player who chose manual production can produce one unit with no cash fee or hired labor. Resolve the queued action using the manual production rules below. A player who chose factory labor bids cannot produce manually that day, even if the bids receive no workers.
- After production finishes, fill queued player goods transfers from available inventory before allocating the sender's stock to Citizen Market commitments. When queued transfers compete for the same stock, process them in the order they entered the queue. For each transfer, move up to its requested quantity from the stock remaining when it is processed. Goods received in this step are available for the recipient's Citizen Market commitments that day.

#### Manual production

- To make a tier-1 good by hand, submit its name. Its order is 1, and the action consumes no materials. Names that differ only in capitalization refer to the same tier-1 good. Preserve the originally registered capitalization in the public catalog.
- To make a higher-tier good by hand, submit a name and two distinct input good IDs. The player must hold and consume one unit of each input. Its order is the sum of the inputs' orders, and its tier is one higher than the highest input tier. The same input pair gives the same good ID in either order. Base goods and recipes use separate ID namespaces. Publish a new recipe ID only after successful production.
- On successful production, add one output unit to the player's inventory under its ID. If the ID is new, add it to the public catalog with the submitted name in its original case, tier, and order. If the ID is already registered, ignore the submitted name and use the existing catalog entry. When multiple players discover the same good on the same day, the first successful action in that day's player order sets the name.

#### Factory construction

A factory produces one kind of good already registered through manual production. To build or duplicate a factory in phase 1, select its output good ID, burn `$3 × order × 4^n` in cash, and consume one unit of that finished good from the player's inventory. The factory's tier equals the output good's tier. Here `order` is the output good's order and `n` is the total number of factories the player owns immediately before the action. Each successful build or duplication increases `n` for the player's next action, including later actions in the same tick. A failed action consumes neither cash nor goods and leaves the count unchanged. A good first made in phase 4 becomes eligible for factory construction on the following day.

### 5. Citizen Market

1. Compute the day's budget as `B = P × $1 + Total Labor Spent`.
2. Sell from each seller's remaining inventory after queued transfers, up to the committed quantity. Unfilled transfer or sale quantities due to a production shortfall carry no penalty. Each unit sold contributes its good's squared order as weight. A sale of quantity `q` of order `o` contributes `q × o²`. Sum those weights for each player and across all players.
3. For a market with positive total weight, compute the clearing rate as `B / total weight`. Calculate each gross payout from the unrounded clearing rate and round it down to whole cents. Any residual cents in the budget are discarded and never credited. Calculate the current sales tax on the rounded gross payout, round the tax to the nearest cent, credit it to the Treasury, and credit the remainder to the seller. Consume the units sold. If nothing sells, make no payouts or tax credits and discard the entire budget for distribution.
4. For each order with sales, publish only the total units sold and their average gross price per unit, rounded to cents. Calculate that price from gross seller payouts before sales tax. The public report groups all goods of the same order and contains no seller names, good names or IDs, individual sales, market budget, or clearing rate. Each seller sees their own payout privately.

### 6. Population, aging, and contacts

1. Calculate `unemployed = employable population − workers hired across all tiers`. If reporting an unemployment rate, use the employable population as its denominator and report zero when there is no employable population. Starting on day 5, the first election day, subtract `floor(0.1 × unemployed)` from citizen population `P` each day, with a minimum population of zero. Skip this deduction on days 1 through 4.
2. Add two citizens per house authorized and paid for in phase 2.
3. Apply player aging and illness. Eliminate and replace each player still ill when their recovery deadline expires.
4. Save an itemized record of today's Treasury transfers for the VP's private audit tomorrow.

## Elections

All three offices are vacant until the first winners take office on day 6. Hold the first election on day 5 and another every 20 days thereafter (days 25, 45, 65, and so on). Each player can include one ballot in their action batch on an election day, casting at most one vote for each contested office. Omit a race to abstain in it.

Tally the ballots after the election day's actions and aging finish. A valid ballot remains counted if its voter is later eliminated that day. An eligible candidate must have been active at the start of the election day and remain active at the tally. Resolve President first, then Vice President, then Judge. For each office, the eligible player with the most votes wins. If eligible players tie for the most votes, the one earliest in the election day's randomized player order wins. An election winner is ineligible for the remaining offices, and votes cast for that player in a later race are skipped. Winners take office the next morning before private reports are delivered, and the counted vote totals and winners become public then.

### Resignation, impeachment, and special elections

- A sitting officer may resign. The seat becomes vacant immediately when the resignation is processed, and the player continues playing as a non-officeholder.
- A sitting official may propose the impeachment of another sitting official. The third officeholder can ratify the proposal with one vote. The proposer and the targeted official cannot supply that ratifying vote.
- A player who holds no office may propose the impeachment of a sitting official. Ratification requires votes from at least two-thirds of all players who hold no office, rounded up to a whole vote. Each eligible player can contribute one ratifying vote per motion.
- A motion filed on day `D` expires at the start of day `D + 15`, or immediately when its target leaves the office named in the motion. Expired motions cannot be ratified.
- Ratification immediately removes the target from office. A vacancy caused by resignation, impeachment, death, or bankruptcy triggers a special election the next day if the seat is still vacant after that day's tally. A special election fills only the vacated offices. Apply the regular vote count, office order, and daily tiebreaker, and exclude players who already hold an office. If a regular election is scheduled for that day, it fills all three offices in one election.

## Court timing and subpoenas

Filing a lawsuit opens a case with a unique case ID, one or more plaintiffs, the other parties, and the claim. The sitting Judge may file in a personal capacity, with the Judge's player listed as a plaintiff, or on behalf of the Republic, with the Republic listed as a plaintiff and the Judge recorded as the filer. The sitting Judge may use all ordinary judicial powers in a case they filed in either capacity.

Any party to a lawsuit may publish a declaration for free. Record the declaration with its case ID and the party who made it, and make it visible to all players as part of the case's public record. The sitting Judge may publish a declaration on behalf of the Republic when the Republic is a party.

Each lawsuit starts open and stays open until the sitting Judge closes it. An open case can have multiple court actions, including multiple investigative subpoenas issued on different days. Each ruling, payment order, and subpoena must reference an open case by ID when announced. Track each action separately through enforcement, delivery, or cancellation. A cancellation identifies both the case and the pending action.

A ruling, payment order, or subpoena announced on day `D` takes effect on day `D + 5`. The sitting Judge may cancel it before that day, including actions announced by a predecessor. Publish a ruling when announced in the Public Case Law Registry with its case ID, parties, claim, verdict, penalty, ruling, and effective day. Mark its enforcement or cancellation in the registry.

To close a case, the sitting Judge submits a closure action with the case ID and a description of the final ruling. The closure takes effect immediately in phase 2. Mark the case closed, record the final ruling description in the Public Case Law Registry, and cancel every pending court action tied to the case, including payment orders still awaiting enforcement that day.

The Judge uses one payment order action for both fines and damages. It specifies the case ID, the player who must pay, the recipient ID, and the amount. A recipient ID of `treasury` makes the payment a fine credited to the Treasury. A player ID makes it damages credited to that player. Both share the same one-order-per-day limit.

Cancel a pending payment order if the payer or a player receiving damages is eliminated before enforcement. When an order comes due in phase 2, check whether the payer has the full amount in cash. If so, debit the payer and credit the specified recipient. If the payer cannot cover the order, transfer all their available cash to the specified recipient, whether that is the Treasury or another player. Then declare the payer bankrupt and immediately eliminate and replace them. Record the bankruptcy in the case registry. The case stays open until the Judge closes it. Historical court and transfer records remain available under their existing access rules.

- A **transfer subpoena** names a player and a specific transaction day. The result covers that player's incoming and outgoing goods and cash transfers on that day. The result is delivered five days after the subpoena is issued.
- A **factory subpoena** names a specific factory ID. If the factory still exists on the fifth day after issuance, the result reveals the good it produces and, for a compound good, the two input goods used in its manual recipe. If the factory is gone, the result reports that it no longer exists.
- A subpoena result goes privately to the sitting Judge when due. Cancellation during the waiting period prevents delivery.

## Aging and illness

- At setup, assign each founding player a random integer age from 20 through 75. At insertion, assign each replacement player a random integer age from 20 through 40. Sample uniformly from the inclusive ranges using the simulation's seeded random number generator.
- In phase 6, increase each surviving player's age by one. A newcomer starts aging on their first day of play. After incrementing age, draw a seeded uniform value in `[0, 1)` for each healthy player. They fall ill if the draw is below `0.1 × (age / 100)^4`. A threshold of one or more makes illness certain.
- A player who falls ill in phase 6 on day `D` can pay to recover during phase 1 on any of days `D + 1` through `D + 5`. The recovery fee is `0.1 × (age / 90) × total money supply`, using the player's age and the money supply immediately before payment. Total money supply is the sum of active players' cash balances and the Treasury balance. Payment clears the illness immediately and the fee is burned.
- If the player has not recovered from that illness by the end of day `D + 5`, they die and are eliminated and replaced under the same rules as bankruptcy.

## Player elimination and replacement

On death or bankruptcy, discard the player's remaining cash, inventory, and factories after settling any partial payment on the order that triggered bankruptcy. Extinguish their unpaid obligations, discard their unresolved actions, and vacate any office they hold. The Judge still decides when to close any lawsuits involving the eliminated player. Remove the player from the social graph and pause the current phase until the operator supplies a replacement profile. Add the newcomer under the [social graph replacement rules](SOCIAL_GRAPH.md#replacement), then resume the same phase. Finish each replacement before processing another elimination. A replacement starts with `max(100, P)` dollars and no goods, where `P` is the citizen population at insertion. The next day opens only after the replacement is in place and the current day finishes. The newcomer first submits actions the following day.

## Other costs

The lawsuit filing fee is `max(3, P / 20)` dollars, where `P` is the citizen population when the case is filed. Charge one fee per case to the filer, including when the Judge files on behalf of the Republic or the case has multiple plaintiffs. Burn the fee. If the filer cannot pay it, the case does not open.

## Acceptance scenarios

- On day 1 the ten founders collectively hold $1,000 and no goods, the population is 100, the Treasury holds $0, and the sales tax rate is 0%.
- If day 7 has a budget of $105 and no sales, nobody receives a payout or sales tax for day 7.
- A replacement inserted when the citizen population is 80 starts with $100 and no goods. At a population of 140, a replacement starts with $140 and no goods.
- A player displays three units of an order-2 good on day 8. The $6 fee is burned, the three units leave inventory, and the player gains six status points. All players see the display on day 9. If the player is later eliminated, their display and six points remain under their name as a memorial.
- If three sellers have equal weight and the daily budget is $100, their gross payouts are $33.33 each. The remaining cent is discarded.
- If the Treasury has $25 and the queue contains a $30 transfer to one player, a house build, and a $5 transfer to another player in that order, the $30 transfer bounces in full, the house build burns $20, and the $5 transfer settles. The President can make either transfer without being a contact of its recipient, but cannot submit a second transfer to either recipient that day.
- With `P = 100`, tiers 1–6 supply 50, 25, 12, 6, 3, and 1 workers respectively, for an employable population of 97. If 50 workers are hired, 47 are unemployed and population falls by four before housing, starting on day 5. A bid in tier 7 cannot add to that supply.
- A factory requesting three workers with enough materials produces three units if it gets all three workers, two units if it gets two workers, and zero units if it gets none.
- A compound-good factory gets three workers and has three units of its first input and two of its second. It makes two finished goods, consumes two of each input, and pays wages for all three workers.
- A player's tier-2 factory lacks an input that their tier-1 factory is scheduled to produce. Both win labor. The tier-2 factory runs first and produces zero. The tier-1 factory produces the missing input later, making it available for sale today or as a factory input on a later day.
- A player queues manual production and then submits a factory labor bid on the same day. The engine accepts the manual action and rejects the labor bid. If the player submits the valid factory bid first, the engine accepts the bid and rejects the manual action.
- When players collectively hold $1,000 and the Treasury holds $250, a broadcast costs $5. Burning that fee leaves $995 in private cash and $250 in the Treasury. If an introduction is the next action, it costs $19.90. Once a player introduces two of their contacts, those two players can DM each other and transfer goods or cash.
- Two houses cost the Treasury $40 on any day. Building them leaves today's advertised labor supply unchanged and adds four citizens after unemployment decay.
- A Treasury transfer can fund a previously sealed bid. A payable fine taking effect today can leave too little cash for a previously sealed bid.
- A player manually produces a tier-1 good named Wood for free. The public catalog registers Wood as order 1 and tier 1. A later production request for WOOD uses the same ID and catalog name.
- Two players manually combine the same two distinct base goods on the same day. The player earlier in the day's order submits Panel, while the other submits Board and lists the inputs in reverse order. Both receive the same order-2, tier-2 good under the name Panel. A recipe with the same input good twice is invalid.
- Combining two distinct order-2, tier-2 goods by hand creates an order-4, tier-3 good. A tier-3 factory can reproduce it with labor after the builder spends one finished unit to construct the factory.
- A player starting with zero factories pays $6 for their first order-2 factory, $24 to duplicate it, and $96 for a third order-2 factory. Each build also consumes one unit of its output good. These costs also apply if all three actions succeed in the same tick.
- For tier 1 with three units available, bids for two units at $0.40 and two units at $0.30 award two and one units respectively at $0.30 per unit. The $0.90 in wages increases today's market budget by $0.90.
- A player starts the auction with $1.00 and wins two tier-2 units at the $0.40 reserve. Their tier-1 bid for one unit at $0.25 is rejected because only $0.20 remains when it is evaluated.
- In tier 1 with at least two units available, a player with $0.60 bids for one unit at $0.50 for one factory and one unit at $0.30 for a second factory. The first provisional fill holds $0.50, so the second bid is rejected. The first settles at the $0.20 reserve and the unused hold is released.
- A player submits two labor bids on the same day for the same factory. The first valid submission goes to the auction and the second is rejected before clearing.
- Two players bid the same maximum price for the last available worker in their tier. If both bids are affordable, the player earlier in the day's seeded order gets the worker. If both bids belong to the same player, the earlier submitted bid gets the worker.
- With eight citizens, tiers 3 through 1 have supplies of one, two, and four workers respectively. If tier 3 has no demand, tier 2 hires one worker, and tier 1 hires all four of its workers, two of the seven employable workers remain unemployed. The population loss rounds down to zero.
- With 19 workers unallocated across all tiers, population falls by one before housing is added. With 20 unallocated workers, it falls by two.
- If 20 workers are unemployed on both day 4 and day 5, unemployment causes no loss on day 4 and reduces population by two on day 5 before housing is added.
- A healthy player who ages from 89 to 90 in phase 6 has a 6.561% chance of falling ill that day. If the recovery fee is assessed at age 90 while players hold $1,000 and the Treasury holds $250, the fee is $125.
- A player who falls ill on day 8 can pay to recover through phase 1 of day 13. Payment clears the illness and burns the fee. If the original illness persists through phase 6 of day 13, the player dies, their remaining assets are discarded, and a newcomer replaces them.
- On election day, A and B tie for President and A appears earlier in the election day's order, so A wins. If A also gets the most VP votes and B has the most among the remaining players, B wins VP. The Judge tally skips votes for A and B. All winners take office the next morning.
- On day 25, the sitting President submits a ballot and a Treasury transfer in the same batch. The transfer is processed under their authority on day 25. The winner takes office on day 26.
- If the President proposes impeaching the Judge and the VP ratifies it on day 8, the Judge leaves office immediately. Players vote for Judge in their day 9 action batches, and the winner takes office on day 10. If a non-officeholder proposes the impeachment and seven players hold no office, five ratifying votes are required.
- A motion filed on day 8 expires at the start of day 23 unless the target leaves the office earlier. If the target goes bankrupt on day 10, the motion expires then and the special election is on day 11.
- If the VP resigns on day 10, the seat is immediately vacant and any impeachment motion targeting that VP expires. The former VP remains an active player, and a special election for VP runs on day 11.
- A bill signed on day 8 is public and in effect on day 8. A sales tax change made directly by the VP on day 8 is used for that day's Citizen Market.
- A factory produces two units during phase 4. Its owner sells one through their own Citizen Market commitment and transfers the other after production to a buyer who committed it for sale. Both players sell one unit that day.
- A player with no starting stock queues a transfer of two units and commits three of the same good for sale. If production yields three, the recipient gets two and the sender sells one. If production yields one, the recipient gets one and the sender sells zero. Neither shortfall incurs a penalty.
- A player queues two transfers of two units each from the same stock, then has three units available after production. The first recipient gets two units, the second gets one, and the sender has zero left to sell.
- Two contacts agree over DM to exchange $4 for a good. One sends the $4 and the other sends nothing. The cash transfer still settles.
- A player sends a DM on day 8. Its recipient can read it before submitting day 9 actions and can use a day 9 DM to reply.
- A player sends a 508-character DM and submits an invalid factory bid on day 8. The DM is delivered on day 9 with its first 495 characters followed by `[...]`. The sender's day 9 prompt and dossier show the truncation warning and why the factory bid was rejected.
- In their day 8 journal, a player describes feeling betrayed and plans to find a different supplier. On day 9, their fresh agent instance sees that entry beside their action report. Other players and any eventual replacement never receive the entry.
- If two sellers provide one order-1 unit and one order-2 unit respectively against a $100 budget, the public report shows one order-1 unit at $20 and one order-2 unit at $80. Each seller sees their own gross payout privately.
- A Treasury transfer on day 6 is included in the VP's private audit on day 7. The public outflow entry omits individual recipients and transfer amounts.
- A player transfers $20 to the Treasury in phase 1. That cash is available for a queued house build in phase 2.
- A fine announced on day 6 takes effect on day 11 before the auction. If the sitting Judge cancels it on day 10, the fine is never collected.
- A payment order with recipient `treasury` credits the Treasury when enforced. The same action with a player ID instead credits damages to that player. Issuing either order uses the Judge's only payment order for that day.
- The Judge files one personal lawsuit and one on behalf of the Republic. The two cases have distinct IDs and list the Judge's player and the Republic as their respective plaintiffs.
- With a citizen population of 100, the Judge files a Republic case and pays a $5 fee from their own cash. The fee is burned. The Judge can later issue a subpoena or ruling in that case.
- Two players file as plaintiffs in one lawsuit. Each plaintiff and the defendant can publish a free declaration. All three declarations appear in the same public case record under its case ID.
- The Judge submits a factory subpoena without an open lawsuit's case ID. The engine rejects it. A valid subpoena for an open case carries that case ID through private delivery to the sitting Judge.
- If a $10 payment order comes due and the player has $8 at enforcement, the named recipient receives the $8, whether that is the Treasury for a fine or another player for damages. The payer goes bankrupt and is replaced before the labor auction. Their inventory, factories, and sealed bids are discarded, and the case stays open until the Judge closes it. If the damages recipient is eliminated before the order comes due, the order is canceled instead.
- A transfer subpoena issued on day 8 for day 6 reveals that day's records privately on day 13. A factory subpoena issued on day 8 reveals its product and any recipe inputs on day 13 only if that factory still exists.
- The Judge issues a transfer subpoena on day 8 and a factory subpoena on day 9 for the same lawsuit. The results are due on days 13 and 14 respectively, under the same case ID. The lawsuit remains open after both deliveries until the Judge closes it.
- In phase 2 of day 8, the Judge closes a case with a final ruling description. The case closes and the description appears in the public registry on day 8. A payment order still awaiting enforcement that day and a subpoena due on day 9 are both canceled.
- A player who dies during phase 6 can still have produced and sold earlier that day. Their factories and remaining inventory are absent when the next day opens.
