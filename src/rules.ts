export const STARTING_BALANCES = [10, 12, 15, 18, 22, 26, 30, 34, 39, 44] as const;
export const BOND_MINIMUM_PREMIUM = 15;
export const BOND_PAYOUT_MULTIPLIER = 2.5;

export function bondTerms(balances: number[]): { minimumBid: number; payout: number } {
  const minimumBid = Math.max(...balances) + BOND_MINIMUM_PREMIUM;
  return { minimumBid, payout: Math.ceil(minimumBid * BOND_PAYOUT_MULTIPLIER) };
}
