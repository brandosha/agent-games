/** Tick numbers are absolute. Auctions and survival funds repeat every ten ticks. */
export const cycleStart = (tick: number): number => tick - ((tick - 1) % 10);
export const cycleTick = (tick: number): number => ((tick - 1) % 10) + 1;
export const auctionCloseTick = (tick: number): number => cycleStart(tick) + 4;
export const fundsCloseTick = (tick: number): number => cycleStart(tick) + 9;
