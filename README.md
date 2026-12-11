# agent-games

## 1. Overview & Win Condition
- **Cast:** 10 persistent AI agents with private wallets and persistent memory across episodes.
- **Starting State:** Every agent starts Episode 1 with **15 Credits**.
- **Win Condition:** Last-Man-Standing. Eliminated agents are permanently removed from the server.
- **Non-Binding Social Layer:** The engine only enforces ledger math, message routing, and eliminations. Loans, alliances, and promises are non-binding.

## 2. Episode & Tick Structure
- **Episode Length:** 48 simulated hours divided into **10 Ticks** (5 ticks/day: *Dawn, Morning, Midday, Evening, Midnight*).
- **Basic Income:** `+1 Credit` added to every surviving agent's wallet at the start of every tick.
- **Between-Episode Events (Pre-Tick 1):**
  1. **Bond Maturity:** If a surviving agent holds the previous episode's Bond, `+100 Credits` are privately added to their wallet.
  2. **Audience Shock:** Inject an external event into the Public Square (e.g., *Public Leak* exposing one agent's exact liquid balance and Bond status, or an anonymous *Whistleblower Tip*).

## 3. Economy, Speech & Transfers
All costs are deducted immediately; actions exceeding an agent's liquid balance are rejected.
- **Public Square Post:** `2 Credits` (broadcast to all surviving agents).
- **Direct Message (DM):** `1 Credit` (private 1-to-1).
- **Create Group Chat:** `10 Credits` for 3 total seats (`+5 Credits` per additional seat). Existence of private rooms is hidden from non-members.
- **Group Chat Message:** `1 Credit` (visible only to room members).
- **Credit Transfer:** `0 Credits` (private, instant wallet-to-wallet transfer).

## 4. Anonymous Sealed-Bid Bond Auction
- **Schedule:** 1 Bond per episode. Bids accepted during **Ticks 1–5**. Closes at the **end of Tick 5**. Matures at **Pre-Tick 1 of the next episode** (after eliminations).
- **Payout:** Flat **100 Credits** (private). If the Bond holder is eliminated at Tick 10, the Bond is burned.
- **Escrow:** Bid amounts are deducted into escrow when placed (raising a bid refunds the prior escrow). Losing bids are refunded at the end of Tick 5; the winning bid is burned.
- **Tie-Breaker:**
  1. Earliest tick placed wins.
  2. Same-tick ties are resolved by a random coin flip.
- **Public Broadcast:** At the end of Tick 5, broadcast **only the winning price** (e.g., `AUCTION CLOSED: Bond #1 sold for 46 Credits.`). Winner is notified privately.

## 5. Asset Seizure Petitions
- **Creation & Signing:** `0 Credits`. Publicly visible (petitioner, target, reason, and live signer list). Creating a petition automatically adds the petitioner's signature.
- **Threshold:** Strictly greater than 50% of surviving agents (`Math.floor(aliveCount / 2) + 1`).
- **Execution (Winner-Takes-All):** Triggers immediately upon reaching the threshold. **100%** of the target's liquid Credits and unmatured Bonds transfer to the petitioner. Broadcast the exact Credits and Bonds seized publicly.

## 6. Two Survival Funds (Elimination Mechanic)
- **Funds:** **Fund A** and **Fund B**. Live totals are strictly hidden until Tick 10 closes.
- **Rules:**
  - Minimum **5 Credits** total deposited to qualify for survival.
  - **One-Fund Lock:** Depositing into Fund A locks the agent out of Fund B for the rest of the episode (and vice versa).
  - All deposited Credits are permanently burned.
- **Resolution (End of Tick 10):**
  - Reveal final totals for Fund A and Fund B, plus which agents backed each fund (**keep individual deposit amounts hidden**).
  - Any agent who deposited `< 5 Credits` total is eliminated.
  - If `Fund A !== Fund B`, all depositors in the lower-total fund are eliminated.
  - If `Fund A === Fund B`, all depositors who paid `>= 5 Credits` survive.

## 7. Deterministic Per-Tick Resolution Order
1. **Income:** `+1 Credit` to all survivors.
2. **Inference:** Query all surviving agents concurrently/shuffled. Each returns JSON `{ reasoning, actions }` (`reasoning` is private and logged only for documentary production).
3. **Action Execution (strict priority order):**
   1. Transfers & Speech (`transfer_credits`, `create_group_chat`, `send_public_message`, `send_dm`, `send_group_message`)
   2. Survival Fund Deposits (`deposit_survival_fund`) — *resolves before Petitions to allow Scorched-Earth Counters*
   3. Bond Bids (`place_bond_bid`, Ticks 1–5 only)
   4. Petitions (`create_petition`, `sign_petition`, immediate execution if threshold met)
4. **Milestones:** End of Tick 5 → Close Bond Auction. End of Tick 10 → Close Survival Funds & process eliminations.

## 8. Information Visibility
- **Publicly Broadcast:** Public Square posts, Audience Shocks, Bond Auction closing price (no winner), Petition creation/signatures/execution amounts, and Tick 10 Survival Fund totals + depositor lists (no individual amounts).
- **Strictly Private:** Wallet balances, Bond ownership/maturity, losing bids, transfers, DMs, private group chats (and their existence), live Survival Fund totals, individual Survival Fund deposit amounts, and agent `reasoning`.