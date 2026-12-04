import { describe, expect, it } from 'vitest';
import { DEFAULT_NOTIFICATION_SETTINGS, isQuietHour, pendingNotifications, snapshotsOf, type NotifyItem, type NotifyInput } from './notify.ts';

// 2026-12-04 12:00 in Kyiv (UTC+2).
const now = Date.UTC(2026, 11, 4, 10) / 1000;
const hour = 3_600;
const day = 86_400;

const item = (o: Partial<NotifyItem>): NotifyItem => ({
  key: o.name ?? 'k', name: 'Sub', period: 'monthly', price: 1_549, currency: 840, lastChargeAt: now - 20 * day,
  nextChargeAt: now + 10 * day, lifecycle: 'active', remindDays: null, mergedKeys: [], account: { maskedPan: '537541******1111' }, ...o,
});

const input = (o: Partial<NotifyInput>): NotifyInput => ({
  items: [], alerts: [], known: new Map(), baseline: false, settings: DEFAULT_NOTIFICATION_SETTINGS, now, ...o,
});

describe('pendingNotifications', () => {
  it('reminds from remindDays calendar days before through the charge day', () => {
    const out = pendingNotifications(input({
      items: [
        // 01:00 tomorrow in Kyiv: tomorrow, even though it's only 13 hours away.
        item({ name: 'Netflix', nextChargeAt: Date.UTC(2026, 11, 4, 23) / 1000 }),
        item({ name: 'Today', nextChargeAt: now + 5 * hour, remindDays: 0 }),
        item({ name: 'Far', nextChargeAt: now + 3 * day }),
        item({ name: 'Early', nextChargeAt: now + 3 * day, remindDays: 3 }),
        item({ name: 'Archived', nextChargeAt: now + hour, lifecycle: 'archived' }),
        item({ name: 'Late', nextChargeAt: now - day }),
      ],
      known: new Map(['Netflix', 'Today', 'Far', 'Early', 'Archived', 'Late'].map(k => [k, { key: k, price: 1_549, currency: 840, lastChargeAt: now - 20 * day }])),
    }));
    expect(out.map(n => n.title)).toEqual(['Netflix renews tomorrow', 'Today renews today', 'Early renews on Monday 7 December']);
    expect(out[0]).toMatchObject({ dedupe: `upcoming:Netflix:${Date.UTC(2026, 11, 4, 23) / 1000}`, body: expect.stringMatching(/^The charge is 15,49.*on card \*1111\.$/) });
  });

  it('announces new subscriptions and price changes only after the baseline', () => {
    const items = [
      item({ name: 'New', lastChargeAt: now - 2 * day }),
      item({ name: 'Old history', lastChargeAt: now - 60 * day }),
      item({ name: 'Pricier', price: 1_999, lastChargeAt: now - day }),
      item({ name: 'Same', lastChargeAt: now - day }),
      item({ name: 'Moved', key: 'new-key', mergedKeys: ['old-key'], lastChargeAt: now - day }),
    ];
    const known = new Map([
      ['Pricier', { key: 'Pricier', price: 1_549, currency: 840, lastChargeAt: now - 31 * day }],
      ['Same', { key: 'Same', price: 1_549, currency: 840, lastChargeAt: now - 31 * day }],
      ['old-key', { key: 'old-key', price: 1_549, currency: 840, lastChargeAt: now - 31 * day }],
    ]);
    const kinds = (o: Partial<NotifyInput>) => pendingNotifications(input({ items, known, ...o })).map(n => [n.kind, n.subscriptionKey]);
    expect(kinds({})).toEqual([['new_subscription', 'New'], ['price_change', 'Pricier']]);
    expect(kinds({ baseline: true })).toEqual([]);
    expect(kinds({ settings: { ...DEFAULT_NOTIFICATION_SETTINGS, kinds: { ...DEFAULT_NOTIFICATION_SETTINGS.kinds, new_subscription: false } } })).toEqual([['price_change', 'Pricier']]);
    const price = pendingNotifications(input({ items, known })).find(n => n.kind === 'price_change')!;
    expect(price.title).toBe('Pricier got more expensive');
    expect(price.body).toMatch(/^It charged 19,99.* on 3 December instead of 15,49.*\.$/);
  });

  it('tells how much to top up the subscriptions card', () => {
    const [n] = pendingNotifications(input({
      alerts: [{ type: 'low_balance', key: 'k', name: 'Netflix', chargeAt: now + day, accountId: 'usd', required: 3_000, balance: 2_500, shortfall: 500, currency: 840 }],
      cards: new Map([['usd', '537541******2222']]),
    }));
    expect(n).toMatchObject({ kind: 'low_balance', title: "Card *2222 can't cover Netflix" });
    expect(n!.body).toMatch(/^Top it up by 5,00.* before 5 December\.$/);
  });

  it('keeps snapshots for merged keys too', () => {
    expect(snapshotsOf([item({ key: 'a', mergedKeys: ['b'] })]).map(s => s.key)).toEqual(['a', 'b']);
  });
});

describe('isQuietHour', () => {
  it('follows the local clock', () => {
    expect(isQuietHour(now, 'Europe/Kyiv')).toBe(false);
    expect(isQuietHour(Date.UTC(2026, 11, 4, 5) / 1000, 'Europe/Kyiv')).toBe(true); // 07:00
    expect(isQuietHour(Date.UTC(2026, 11, 4, 19) / 1000, 'Europe/Kyiv')).toBe(true); // 21:00
  });
});
