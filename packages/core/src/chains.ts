import { addPeriod, PERIOD_DAYS } from './money.ts';
import type { Period } from './types.ts';

const DAY = 86_400;

/** How far a charge may land from its expected date and still continue a billing chain. */
export const chainTolerance = (period: Period) => Math.max(2, PERIOD_DAYS[period] * 0.1) * DAY;

/** Seconds between `t` and the closest date one or two periods away from `from`, in either direction. */
const offBy = (t: number, from: number, period: Period) =>
  Math.min(...[1, 2, -1, -2].map(k => Math.abs(t - addPeriod(from, period, k))));

/** `t` lands one or two periods away from one of `times`. */
export const fitsChain = (t: number, times: readonly number[], period: Period) =>
  times.some(s => offBy(t, s, period) <= chainTolerance(period));

/**
 * Splits charges into billing chains: each chain charges every `period` on its own day. Two subscriptions
 * from one merchant at the same price (YouTube Premium and a channel membership, say) interleave in time;
 * this pulls them apart. Input sorted by time.
 */
export const splitChains = <T extends { time: number }>(items: readonly T[], period: Period) => {
  const chains: T[][] = [];
  for (const t of items) {
    let best: T[] | undefined;
    let bestErr = chainTolerance(period);
    for (const chain of chains) {
      const err = offBy(t.time, chain.at(-1)!.time, period);
      if (err <= bestErr) [best, bestErr] = [chain, err];
    }
    best ? best.push(t) : chains.push([t]);
  }
  return chains;
};
