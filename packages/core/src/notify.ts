import type { Alert } from './alerts.ts';
import { formatMoney } from './money.ts';
import type { CurrencyCode, Period } from './types.ts';

export type NotificationKind = 'upcoming' | 'low_balance' | 'new_subscription' | 'price_change';
export const NOTIFICATION_KINDS: NotificationKind[] = ['upcoming', 'low_balance', 'new_subscription', 'price_change'];

export interface NotificationSettings {
  kinds: Record<NotificationKind, boolean>;
  /** IANA zone of the person's device: reminder days and quiet hours follow it. */
  timeZone: string;
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  kinds: { upcoming: true, low_balance: true, new_subscription: true, price_change: true },
  timeZone: 'Europe/Kyiv',
};

/** Notifications go out between these local hours; outside them the run waits for morning. */
export const NOTIFY_HOURS = { from: 9, to: 21 } as const;

export interface NotifyItem {
  key: string;
  name: string;
  period: Period;
  price: number;
  currency: CurrencyCode;
  lastChargeAt: number;
  nextChargeAt: number;
  lifecycle: 'active' | 'inactive' | 'archived';
  remindDays: number | null;
  mergedKeys: string[];
  account: { maskedPan: string | null } | null;
}

/** What the last run saw of a subscription, to spot new ones and price changes. */
export interface NotifySnapshot {
  key: string;
  price: number;
  currency: CurrencyCode;
  lastChargeAt: number;
}

export interface PendingNotification {
  /** One notification per dedupe key, ever. */
  dedupe: string;
  kind: NotificationKind;
  subscriptionKey: string;
  title: string;
  body: string;
}

export interface NotifyInput {
  items: NotifyItem[];
  alerts: Alert[];
  /** Earlier snapshots by key. */
  known: Map<string, NotifySnapshot>;
  /** History is still loading (or this is the first run): record what's there without announcing it. */
  baseline: boolean;
  settings: NotificationSettings;
  now: number;
  /** Masked card number by account id, for low-balance texts. */
  cards?: Map<string, string | null>;
}

const DAY = 86_400;
/** A subscription first seen this long after its last charge is old history, not news. */
const NEWS_WINDOW = 14 * DAY;

const PERIOD_WORDS: Record<Period, string> = {
  weekly: 'every week',
  monthly: 'every month',
  quarterly: 'every 3 months',
  semiannual: 'every 6 months',
  annual: 'every year',
};

const safeZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return tz;
  } catch {
    return DEFAULT_NOTIFICATION_SETTINGS.timeZone;
  }
};

const localParts = (unix: number, tz: string) => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(unix * 1000));
  const get = (t: string) => Number(parts.find(p => p.type === t)?.value);
  return { day: Date.UTC(get('year'), get('month') - 1, get('day')) / 86_400_000, hour: get('hour') };
};

/** Whole calendar days from `now` to `at` in the zone: 0 today, 1 tomorrow. */
export const calendarDaysUntil = (at: number, now: number, tz: string) => localParts(at, tz).day - localParts(now, tz).day;

export const isQuietHour = (now: number, tz: string) => {
  const { hour } = localParts(now, safeZone(tz));
  return hour < NOTIFY_HOURS.from || hour >= NOTIFY_HOURS.to;
};

const card = (pan: string | null | undefined) => (pan ? `card *${pan.slice(-4)}` : 'your card');

const whenText = (days: number, at: number, tz: string) =>
  days === 0 ? 'today' : days === 1 ? 'tomorrow' : `on ${new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(at * 1000))}`;

const dateText = (at: number, tz: string) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'long' }).format(new Date(at * 1000));

/**
 * Decides what to tell the person now. Callers store each result by `dedupe` and send only the new ones.
 * - upcoming: from `remindDays` (default 1) calendar days before the charge, through the charge day.
 * - low_balance: the subscriptions card won't cover charges in the next days (see computeAlerts).
 * - new_subscription: a series that wasn't there last run and charged recently.
 * - price_change: a known subscription charged a different amount in the same currency.
 */
export const pendingNotifications = (input: NotifyInput): PendingNotification[] => {
  const { items, alerts, known, baseline, settings, now, cards } = input;
  const tz = safeZone(settings.timeZone);
  const on = settings.kinds;
  const out: PendingNotification[] = [];
  const active = items.filter(i => i.lifecycle === 'active');

  if (on.upcoming) {
    for (const i of active) {
      const days = calendarDaysUntil(i.nextChargeAt, now, tz);
      if (days < 0 || days > (i.remindDays ?? 1)) continue;
      out.push({
        dedupe: `upcoming:${i.key}:${i.nextChargeAt}`,
        kind: 'upcoming',
        subscriptionKey: i.key,
        title: `${i.name} renews ${whenText(days, i.nextChargeAt, tz)}`,
        body: `The charge is ${formatMoney(i.price, i.currency)} on ${card(i.account?.maskedPan)}.`,
      });
    }
  }

  if (on.low_balance) {
    for (const a of alerts) {
      if (a.type !== 'low_balance') continue;
      out.push({
        dedupe: `low_balance:${a.key}:${a.chargeAt}`,
        kind: 'low_balance',
        subscriptionKey: a.key,
        title: `${card(cards?.get(a.accountId))} can't cover ${a.name}`.replace(/^./, c => c.toUpperCase()),
        body: `Top it up by ${formatMoney(a.shortfall, a.currency)} before ${dateText(a.chargeAt, tz)}.`,
      });
    }
  }

  if (!baseline) {
    for (const i of active) {
      const prev = known.get(i.key) ?? i.mergedKeys.map(k => known.get(k)).find(Boolean);
      if (!prev) {
        if (!on.new_subscription || now - i.lastChargeAt > NEWS_WINDOW) continue;
        out.push({
          dedupe: `new_subscription:${i.key}`,
          kind: 'new_subscription',
          subscriptionKey: i.key,
          title: `UnReSub found a new subscription: ${i.name}`,
          body: `It charges ${formatMoney(i.price, i.currency)} ${PERIOD_WORDS[i.period]}, last on ${dateText(i.lastChargeAt, tz)}.`,
        });
        continue;
      }
      if (!on.price_change || prev.currency !== i.currency || prev.price === i.price || i.lastChargeAt <= prev.lastChargeAt) continue;
      out.push({
        dedupe: `price_change:${i.key}:${i.lastChargeAt}`,
        kind: 'price_change',
        subscriptionKey: i.key,
        title: `${i.name} got ${i.price > prev.price ? 'more expensive' : 'cheaper'}`,
        body: `It charged ${formatMoney(i.price, i.currency)} on ${dateText(i.lastChargeAt, tz)} instead of ${formatMoney(prev.price, prev.currency)}.`,
      });
    }
  }

  return out;
};

/** Snapshot rows for the next run: every series, including keys folded into others. */
export const snapshotsOf = (items: NotifyItem[]): NotifySnapshot[] =>
  items.flatMap(i => [i.key, ...i.mergedKeys].map(key => ({ key, price: i.price, currency: i.currency, lastChargeAt: i.lastChargeAt })));
