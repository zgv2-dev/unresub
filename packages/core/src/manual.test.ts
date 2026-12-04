import { describe, expect, it } from 'vitest';
import { groupKeyOf } from './catalog.ts';
import { buildManualSubscriptions } from './manual.ts';
import { detectSubscriptions } from './detect.ts';
import { makeSeries } from './fixtures.ts';
import { addPeriod } from './money.ts';

const now = Date.UTC(2026, 10, 23) / 1000;
const day = 86_400;

describe('manual subscriptions', () => {
  const gym = makeSeries({ description: 'SPORTLIFE KYIV 0042', period: 'monthly', price: 90_000, currency: 980, count: 1, last: now - 40 * day }, 'acc');
  const coffee = makeSeries({ description: 'SPORTLIFE KYIV 0042', period: 'monthly', price: 6_500, currency: 980, count: 1, last: now - 20 * day }, 'acc');

  it('builds from one transaction and picks up later matching charges only', () => {
    const t = gym[0]!;
    const manual = { key: 'manual:1', groupKey: groupKeyOf(t), matchAmount: 90_000, period: 'monthly' as const, name: 'Gym', serviceId: null, transactionIds: [t.id] };
    let { subscriptions, claimed } = buildManualSubscriptions([manual], [...gym, ...coffee], { now });
    expect(subscriptions).toMatchObject([{ key: 'manual:1', chargeCount: 1, nextChargeAt: addPeriod(t.time, 'monthly'), status: 'overdue' }]);
    expect(claimed.has(coffee[0]!.id)).toBe(false);

    const next = makeSeries({ description: 'SPORTLIFE KYIV 0099', period: 'monthly', price: 91_000, currency: 980, count: 1, last: now - 5 * day }, 'acc');
    ({ subscriptions } = buildManualSubscriptions([manual], [...gym, ...coffee, ...next], { now }));
    expect(subscriptions[0]).toMatchObject({ chargeCount: 2, price: 91_000, status: 'active' });
  });

  it('matches any amount when asked', () => {
    const manual = { key: 'manual:2', groupKey: groupKeyOf(gym[0]!), matchAmount: null, period: 'monthly' as const, name: 'Gym', serviceId: null, transactionIds: [] };
    expect(buildManualSubscriptions([manual], [...gym, ...coffee], { now }).subscriptions[0]?.chargeCount).toBe(2);
  });

  it('follows the merchant to a card in another currency', () => {
    const t = gym[0]!;
    const manual = { key: 'manual:3', groupKey: groupKeyOf(t), matchAmount: 90_000, period: 'monthly' as const, name: 'Gym', serviceId: null, transactionIds: [t.id] };
    const usd = makeSeries({ description: 'SPORTLIFE KYIV 0042', period: 'monthly', price: 2_200, currency: 840, count: 1, last: now - 8 * day }, 'acc-usd')
      .map(x => ({ ...x, accountCurrency: 840, amount: x.operationAmount }));
    const toLocal = (minor: number, c: number) => (c === 840 ? Math.round(minor * 41.5) : null);
    const { subscriptions } = buildManualSubscriptions([manual], [...gym, ...coffee, ...usd], { now, toLocal });
    expect(subscriptions[0]).toMatchObject({ chargeCount: 2, currency: 840, accountId: 'acc-usd', status: 'active' });
  });
});

describe('one merchant, two subscriptions at nearly the same price', () => {
  // A channel membership on the 30th to one card, Premium on the 5th to another: both "GOOGLE *YouTube".
  const at = (m: number, d: number) => Date.UTC(2026, m, d, 10) / 1000;
  const charge = (id: string, time: number, price: number, accountId: string) => ({
    id, accountId, time, description: 'GOOGLE *YouTube', mcc: 5815, amount: -price, accountCurrency: 980, operationAmount: -price, operationCurrency: 980,
  });
  const txns = [
    charge('a1', at(8, 30), 29_900, 'c4750'), charge('a2', at(9, 30), 29_900, 'c4750'), charge('b1', at(10, 5), 30_000, 'c8484'),
    charge('a3', at(10, 30), 29_900, 'c4750'), charge('b2', at(11, 4), 30_000, 'c8484'),
  ];
  const now = at(11, 5);

  it('detection finds two subscriptions', () => {
    const subs = detectSubscriptions(txns, { now });
    expect(subs.map(s => s.transactionIds.toSorted())).toEqual(expect.arrayContaining([['a1', 'a2', 'a3'], ['b1', 'b2']]));
    expect(subs).toHaveLength(2);
  });

  it('a split-off subscription and the one it came from each keep their own future charges', () => {
    const groupKey = groupKeyOf(txns[0]!);
    const channel = { key: 'manual:ch', groupKey, matchAmount: 29_900, period: 'monthly' as const, name: 'Channel', serviceId: null, transactionIds: ['a1', 'a2', 'a3'] };
    const premium = { key: 'manual:yp', groupKey, matchAmount: 30_000, period: 'monthly' as const, name: 'Premium', serviceId: null, transactionIds: ['b1', 'b2'], chainOnly: true };
    const later = [charge('a4', at(11, 30), 30_000, 'c4750'), charge('b3', at(12, 4), 30_000, 'c8484')];
    const { subscriptions } = buildManualSubscriptions([channel, premium], [...txns, ...later], { now: at(12, 5) });
    expect(Object.fromEntries(subscriptions.map(s => [s.key, s.transactionIds.toSorted()]))).toEqual({
      'manual:ch': ['a1', 'a2', 'a3', 'a4'],
      'manual:yp': ['b1', 'b2', 'b3'],
    });
  });
});
