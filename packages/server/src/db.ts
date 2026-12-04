import { DatabaseSync } from 'node:sqlite';
import type { ManualSubscription, Period, Transaction } from '@unresub/core';
import type { SourceAccount, SourceKind, SourceTransaction } from './sources/types.ts';

const SCHEMA = /* sql */ `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS sources (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL,
  name            TEXT NOT NULL,
  credentials_enc TEXT NOT NULL,          -- AES-256-GCM, see crypto.ts
  webhook_secret  TEXT NOT NULL,
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id                   TEXT PRIMARY KEY,
  source_id            TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  external_id          TEXT NOT NULL,
  currency             INTEGER NOT NULL,
  balance              INTEGER NOT NULL,
  credit_limit         INTEGER NOT NULL DEFAULT 0,
  masked_pan           TEXT,
  iban                 TEXT,
  type                 TEXT,
  is_subscription_card INTEGER NOT NULL DEFAULT 0, -- for "subs still on main card" + low-balance warnings
  backfilled_from      INTEGER,                   -- oldest time fetched so far
  synced_to            INTEGER,                   -- newest time fetched so far
  updated_at           INTEGER NOT NULL,
  UNIQUE (source_id, external_id)
);

CREATE TABLE IF NOT EXISTS transactions (
  id                 TEXT PRIMARY KEY,
  account_id         TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  time               INTEGER NOT NULL,
  description        TEXT NOT NULL,
  mcc                INTEGER,
  amount             INTEGER NOT NULL,
  account_currency   INTEGER NOT NULL,
  operation_amount   INTEGER NOT NULL,
  operation_currency INTEGER NOT NULL,
  counter_name       TEXT,
  hold               INTEGER NOT NULL DEFAULT 0,
  raw                TEXT
);
CREATE INDEX IF NOT EXISTS transactions_time ON transactions(time);

-- monobank /bank/currency snapshots, so foreign-card charges get the rate closest to when they happened.
CREATE TABLE IF NOT EXISTS rate_snapshots (
  fetched_at INTEGER NOT NULL,
  currency   INTEGER NOT NULL,
  rate_buy   REAL,
  rate_sell  REAL,
  rate_cross REAL,
  PRIMARY KEY (fetched_at, currency)
);

-- Subscriptions the user created from a transaction detection missed (see core/manual.ts).
CREATE TABLE IF NOT EXISTS manual_subscriptions (
  key          TEXT PRIMARY KEY,   -- 'manual:<id>'
  group_key    TEXT NOT NULL,      -- merchant group; future debits in it are picked up
  match_amount INTEGER,            -- NULL = any amount
  period       TEXT NOT NULL,
  name         TEXT NOT NULL,
  service_id   TEXT,
  txn_ids      TEXT NOT NULL,      -- JSON array of attached transaction ids
  chain_only   INTEGER NOT NULL DEFAULT 0, -- split off another subscription: only its own billing chain
  created_at   INTEGER NOT NULL
);

-- Charges the user unlinked from a subscription: left out of detection and manual matching.
CREATE TABLE IF NOT EXISTS excluded_transactions (
  txn_id           TEXT PRIMARY KEY,
  subscription_key TEXT,
  created_at       INTEGER NOT NULL
);

-- Merchant groups the user split into separate subscriptions by price.
CREATE TABLE IF NOT EXISTS split_groups (
  group_key  TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

-- User edits on top of detection, keyed by the detection key so re-detection keeps them.
CREATE TABLE IF NOT EXISTS subscription_overrides (
  key         TEXT PRIMARY KEY,
  name        TEXT,
  service_id  TEXT,
  period      TEXT,
  status      TEXT,             -- 'confirmed' | NULL (old 'ignored' rows migrate to suppressed_subscriptions)
  cancel_url  TEXT,
  notes       TEXT,
  remind_days INTEGER,          -- reminder lead time, for later notifications
  merged_into TEXT,             -- fold this series into another key
  archived_at INTEGER,          -- archived by the user at this time; a newer charge brings it back
  updated_at  INTEGER NOT NULL
);

-- "Not a subscription": detection never proposes these keys again and their charges stay plain transactions.
CREATE TABLE IF NOT EXISTS suppressed_subscriptions (
  key        TEXT PRIMARY KEY,  -- detection key (groupKey or groupKey|amount)
  group_key  TEXT NOT NULL,     -- "Make it a subscription" on this merchant clears it
  batch      TEXT NOT NULL,     -- one dismissal, undone together
  manual     TEXT,              -- JSON of a manual subscription deleted by the dismissal, for Undo
  created_at INTEGER NOT NULL
);

-- Everything UnReSub told the person, once per dedupe key. The Android app pulls these by id.
CREATE TABLE IF NOT EXISTS notifications (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe           TEXT NOT NULL UNIQUE,
  kind             TEXT NOT NULL,
  subscription_key TEXT,
  title            TEXT NOT NULL,
  body             TEXT NOT NULL,
  created_at       INTEGER NOT NULL
);

-- What the last notification run saw of each subscription, to spot new ones and price changes.
CREATE TABLE IF NOT EXISTS notify_snapshots (
  key            TEXT PRIMARY KEY,
  price          INTEGER NOT NULL,
  currency       INTEGER NOT NULL,
  last_charge_at INTEGER NOT NULL
);

-- Browser push endpoints (Web Push), one per browser the person turned notifications on in.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint   TEXT PRIMARY KEY,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export interface AccountRow {
  id: string;
  source_id: string;
  external_id: string;
  currency: number;
  balance: number;
  credit_limit: number;
  masked_pan: string | null;
  iban: string | null;
  type: string | null;
  is_subscription_card: number;
  backfilled_from: number | null;
  synced_to: number | null;
  updated_at: number;
}

export interface SourceRow {
  id: string;
  kind: SourceKind;
  name: string;
  credentials_enc: string;
  webhook_secret: string;
  created_at: number;
}

export interface OverrideRow {
  key: string;
  name: string | null;
  service_id: string | null;
  period: Period | null;
  status: 'confirmed' | null;
  cancel_url: string | null;
  notes: string | null;
  remind_days: number | null;
  merged_into: string | null;
  archived_at: number | null;
  updated_at: number;
}

export interface NotificationRecord {
  id: number;
  dedupe: string;
  kind: string;
  subscriptionKey: string | null;
  title: string;
  body: string;
  createdAt: number;
}

export interface PushSubscriptionRow {
  endpoint: string;
  p256dh: string;
  auth: string;
  created_at: number;
}

const toNotification = (r: Record<string, any>): NotificationRecord => ({
  id: r.id, dedupe: r.dedupe, kind: r.kind, subscriptionKey: r.subscription_key, title: r.title, body: r.body, createdAt: r.created_at,
});

const now = () => Math.floor(Date.now() / 1000);

/** Merchant part of a detection key: 'svc:x|840|999' -> 'svc:x|840'. */
export const groupOfKey = (key: string) => key.split('|').slice(0, 2).join('|');

/** Hidden subscriptions (status 'ignored') used to stay listed; they become suppression rules, charges go back to Transactions. */
const migrateHidden = (db: DatabaseSync) => {
  const hidden = db.prepare("SELECT key FROM subscription_overrides WHERE status = 'ignored'").all() as { key: string }[];
  if (!hidden.length) return;
  const ins = db.prepare('INSERT OR IGNORE INTO suppressed_subscriptions (key, group_key, batch, manual, created_at) VALUES (?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  try {
    for (const { key } of hidden) {
      if (key.startsWith('manual:')) {
        const m = db.prepare('SELECT * FROM manual_subscriptions WHERE key = ?').get(key) as Record<string, any> | undefined;
        if (m) {
          for (const k of new Set([m.group_key, m.match_amount != null ? `${m.group_key}|${m.match_amount}` : m.group_key])) {
            ins.run(k, groupOfKey(k), `migrated:${key}`, null, now());
          }
          db.prepare('DELETE FROM manual_subscriptions WHERE key = ?').run(key);
        }
      } else {
        ins.run(key, groupOfKey(key), `migrated:${key}`, null, now());
      }
    }
    db.exec("UPDATE subscription_overrides SET status = NULL WHERE status = 'ignored'");
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
};

export const openDb = (path: string) => {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  // Migrations for databases created before a column existed.
  const cols = (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name));
  if (!cols('subscription_overrides').has('merged_into')) db.exec('ALTER TABLE subscription_overrides ADD COLUMN merged_into TEXT');
  if (!cols('subscription_overrides').has('archived_at')) db.exec('ALTER TABLE subscription_overrides ADD COLUMN archived_at INTEGER');
  if (!cols('manual_subscriptions').has('chain_only')) db.exec('ALTER TABLE manual_subscriptions ADD COLUMN chain_only INTEGER NOT NULL DEFAULT 0');
  migrateHidden(db);

  const q = {
    insertSource: db.prepare(
      'INSERT INTO sources (id, kind, name, credentials_enc, webhook_secret, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    sources: db.prepare('SELECT * FROM sources ORDER BY created_at'),
    source: db.prepare('SELECT * FROM sources WHERE id = ?'),
    deleteSource: db.prepare('DELETE FROM sources WHERE id = ?'),
    setCredentials: db.prepare('UPDATE sources SET credentials_enc = ? WHERE id = ?'),
    upsertAccount: db.prepare(`
      INSERT INTO accounts (id, source_id, external_id, currency, balance, credit_limit, masked_pan, iban, type, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (source_id, external_id) DO UPDATE SET
        balance = excluded.balance, credit_limit = excluded.credit_limit, masked_pan = excluded.masked_pan,
        iban = excluded.iban, type = excluded.type, currency = excluded.currency, updated_at = excluded.updated_at`),
    accounts: db.prepare('SELECT * FROM accounts ORDER BY source_id, currency'),
    accountsBySource: db.prepare('SELECT * FROM accounts WHERE source_id = ?'),
    accountByExternal: db.prepare('SELECT * FROM accounts WHERE source_id = ? AND external_id = ?'),
    setSubCard: db.prepare('UPDATE accounts SET is_subscription_card = ? WHERE id = ?'),
    setBalance: db.prepare('UPDATE accounts SET balance = ?, updated_at = ? WHERE id = ?'),
    setProgress: db.prepare(
      'UPDATE accounts SET backfilled_from = MIN(COALESCE(backfilled_from, ?), ?), synced_to = MAX(COALESCE(synced_to, ?), ?) WHERE id = ?',
    ),
    upsertTxn: db.prepare(`
      INSERT INTO transactions (id, account_id, time, description, mcc, amount, account_currency, operation_amount, operation_currency, counter_name, hold, raw)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        hold = excluded.hold, amount = excluded.amount, operation_amount = excluded.operation_amount, raw = excluded.raw`),
    txns: db.prepare('SELECT id, account_id, time, description, mcc, amount, account_currency, operation_amount, operation_currency, counter_name, hold FROM transactions WHERE time >= ? ORDER BY time'),
    txnRaw: db.prepare('SELECT raw FROM transactions WHERE id = ?'),
    insertRate: db.prepare('INSERT OR REPLACE INTO rate_snapshots (fetched_at, currency, rate_buy, rate_sell, rate_cross) VALUES (?, ?, ?, ?, ?)'),
    rateNear: db.prepare('SELECT * FROM rate_snapshots WHERE currency = ? ORDER BY ABS(fetched_at - ?) LIMIT 1'),
    overrides: db.prepare('SELECT * FROM subscription_overrides'),
    upsertOverride: db.prepare(`
      INSERT INTO subscription_overrides (key, name, service_id, period, status, cancel_url, notes, remind_days, merged_into, archived_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET
        name = excluded.name, service_id = excluded.service_id, period = excluded.period, status = excluded.status,
        cancel_url = excluded.cancel_url, notes = excluded.notes, remind_days = excluded.remind_days, merged_into = excluded.merged_into,
        archived_at = excluded.archived_at, updated_at = excluded.updated_at`),
    manuals: db.prepare('SELECT * FROM manual_subscriptions ORDER BY created_at'),
    insertManual: db.prepare(
      'INSERT INTO manual_subscriptions (key, group_key, match_amount, period, name, service_id, txn_ids, chain_only, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    deleteManual: db.prepare('DELETE FROM manual_subscriptions WHERE key = ?'),
    txn: db.prepare('SELECT id FROM transactions WHERE id = ?'),
    excluded: db.prepare('SELECT txn_id FROM excluded_transactions'),
    exclude: db.prepare('INSERT OR REPLACE INTO excluded_transactions (txn_id, subscription_key, created_at) VALUES (?, ?, ?)'),
    unexclude: db.prepare('DELETE FROM excluded_transactions WHERE txn_id = ?'),
    setManualTxns: db.prepare('UPDATE manual_subscriptions SET txn_ids = ? WHERE key = ?'),
    splitGroups: db.prepare('SELECT group_key FROM split_groups'),
    addSplit: db.prepare('INSERT OR IGNORE INTO split_groups (group_key, created_at) VALUES (?, ?)'),
    removeSplit: db.prepare('DELETE FROM split_groups WHERE group_key = ?'),
    suppressed: db.prepare('SELECT key FROM suppressed_subscriptions'),
    suppress: db.prepare('INSERT OR REPLACE INTO suppressed_subscriptions (key, group_key, batch, manual, created_at) VALUES (?, ?, ?, ?, ?)'),
    batch: db.prepare('SELECT * FROM suppressed_subscriptions WHERE batch = ?'),
    deleteBatch: db.prepare('DELETE FROM suppressed_subscriptions WHERE batch = ?'),
    unsuppressGroup: db.prepare('DELETE FROM suppressed_subscriptions WHERE group_key = ?'),
    insertNotification: db.prepare(
      'INSERT OR IGNORE INTO notifications (dedupe, kind, subscription_key, title, body, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    notificationsAfter: db.prepare('SELECT * FROM notifications WHERE id > ? ORDER BY id LIMIT ?'),
    recentNotifications: db.prepare('SELECT * FROM notifications ORDER BY id DESC LIMIT ?'),
    lastNotificationId: db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM notifications'),
    snapshots: db.prepare('SELECT * FROM notify_snapshots'),
    upsertSnapshot: db.prepare(
      'INSERT INTO notify_snapshots (key, price, currency, last_charge_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET price = excluded.price, currency = excluded.currency, last_charge_at = excluded.last_charge_at',
    ),
    pushSubs: db.prepare('SELECT * FROM push_subscriptions'),
    addPushSub: db.prepare('INSERT OR REPLACE INTO push_subscriptions (endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?)'),
    removePushSub: db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?'),
    setting: db.prepare('SELECT value FROM user_settings WHERE key = ?'),
    setSetting: db.prepare('INSERT INTO user_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'),
  };

  return {
    raw: db,
    close: () => db.close(),

    insertSource: (s: Omit<SourceRow, 'created_at'>) =>
      void q.insertSource.run(s.id, s.kind, s.name, s.credentials_enc, s.webhook_secret, now()),
    listSources: () => q.sources.all() as unknown as SourceRow[],
    getSource: (id: string) => q.source.get(id) as unknown as SourceRow | undefined,
    deleteSource: (id: string) => void q.deleteSource.run(id),
    setCredentials: (id: string, enc: string) => void q.setCredentials.run(enc, id),

    upsertAccounts: (sourceId: string, accounts: SourceAccount[]) => {
      for (const a of accounts) {
        q.upsertAccount.run(
          `${sourceId}:${a.externalId}`, sourceId, a.externalId, a.currency, a.balance, a.creditLimit,
          a.maskedPan, a.iban, a.type, now(),
        );
      }
    },
    listAccounts: () => q.accounts.all() as unknown as AccountRow[],
    accountsBySource: (sourceId: string) => q.accountsBySource.all(sourceId) as unknown as AccountRow[],
    accountByExternal: (sourceId: string, externalId: string) =>
      q.accountByExternal.get(sourceId, externalId) as unknown as AccountRow | undefined,
    setSubscriptionCard: (accountId: string, value: boolean) => void q.setSubCard.run(value ? 1 : 0, accountId),
    setBalance: (accountId: string, balance: number) => void q.setBalance.run(balance, now(), accountId),
    markProgress: (accountId: string, from: number, to: number) => void q.setProgress.run(from, from, to, to, accountId),

    insertTransactions: (accountId: string, txns: SourceTransaction[]) => {
      db.exec('BEGIN');
      try {
        for (const t of txns) {
          q.upsertTxn.run(
            t.id, accountId, t.time, t.description, t.mcc, t.amount, t.accountCurrency, t.operationAmount,
            t.operationCurrency, t.counterName ?? null, t.hold ? 1 : 0, JSON.stringify(t.raw),
          );
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    listTransactions: (since = 0): Transaction[] =>
      (q.txns.all(since) as Record<string, any>[]).map(r => ({
        id: r.id,
        accountId: r.account_id,
        time: r.time,
        description: r.description,
        mcc: r.mcc,
        amount: r.amount,
        accountCurrency: r.account_currency,
        operationAmount: r.operation_amount,
        operationCurrency: r.operation_currency,
        counterName: r.counter_name,
        hold: !!r.hold,
      })),

    /** Everything the bank sent for one transaction, as stored (null for rows without it). */
    transactionRaw: (id: string): Record<string, unknown> | null => {
      const r = q.txnRaw.get(id) as { raw: string | null } | undefined;
      try {
        const v: unknown = r?.raw ? JSON.parse(r.raw) : null;
        return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    },

    insertRates: (at: number, rates: { currency: number; buy?: number; sell?: number; cross?: number }[]) => {
      for (const r of rates) q.insertRate.run(at, r.currency, r.buy ?? null, r.sell ?? null, r.cross ?? null);
    },
    rateNear: (currency: number, time: number) =>
      q.rateNear.get(currency, time) as unknown as
        | { fetched_at: number; currency: number; rate_buy: number | null; rate_sell: number | null; rate_cross: number | null }
        | undefined,

    listOverrides: () => q.overrides.all() as unknown as OverrideRow[],
    upsertOverride: (o: Omit<OverrideRow, 'updated_at' | 'archived_at'> & { archived_at?: number | null }) =>
      void q.upsertOverride.run(o.key, o.name, o.service_id, o.period, o.status, o.cancel_url, o.notes, o.remind_days, o.merged_into, o.archived_at ?? null, now()),
    listManual: (): ManualSubscription[] =>
      (q.manuals.all() as Record<string, any>[]).map(r => ({
        key: r.key, groupKey: r.group_key, matchAmount: r.match_amount, period: r.period, name: r.name,
        serviceId: r.service_id, transactionIds: JSON.parse(r.txn_ids), ...(r.chain_only ? { chainOnly: true } : {}),
      })),
    insertManual: (m: ManualSubscription) =>
      void q.insertManual.run(m.key, m.groupKey, m.matchAmount, m.period, m.name, m.serviceId, JSON.stringify(m.transactionIds), m.chainOnly ? 1 : 0, now()),
    deleteManual: (key: string) => void q.deleteManual.run(key),
    excludedIds: () => new Set((q.excluded.all() as { txn_id: string }[]).map(r => r.txn_id)),
    excludeTransaction: (txnId: string, subscriptionKey: string | null) => void q.exclude.run(txnId, subscriptionKey, now()),
    unexcludeTransactions: (ids: string[]) => ids.forEach(id => q.unexclude.run(id)),
    setManualTransactionIds: (key: string, ids: string[]) => void q.setManualTxns.run(JSON.stringify(ids), key),
    splitGroups: () => new Set((q.splitGroups.all() as { group_key: string }[]).map(r => r.group_key)),
    setSplit: (groupKey: string, split: boolean) => void (split ? q.addSplit.run(groupKey, now()) : q.removeSplit.run(groupKey)),

    suppressedKeys: () => new Set((q.suppressed.all() as { key: string }[]).map(r => r.key)),
    /** Records one "Not a subscription" dismissal; a manual subscription in it is kept for Undo. */
    suppress: (batch: string, keys: string[], manual?: ManualSubscription) =>
      keys.forEach((k, i) => q.suppress.run(k, groupOfKey(k), batch, i === 0 && manual ? JSON.stringify(manual) : null, now())),
    /** Undo a dismissal: drops its rules and returns the manual subscription it removed, if any. */
    unsuppressBatch: (batch: string) => {
      const rows = q.batch.all(batch) as { manual: string | null }[];
      q.deleteBatch.run(batch);
      const m = rows.find(r => r.manual)?.manual;
      return { found: rows.length > 0, manual: m ? (JSON.parse(m) as ManualSubscription) : null };
    },
    unsuppressGroup: (groupKey: string) => void q.unsuppressGroup.run(groupKey),

    /** Stores a notification unless its dedupe key was used before; returns the new row or null. */
    addNotification: (n: { dedupe: string; kind: string; subscriptionKey: string | null; title: string; body: string }, at = now()) => {
      const r = q.insertNotification.run(n.dedupe, n.kind, n.subscriptionKey, n.title, n.body, at);
      return r.changes ? ({ id: Number(r.lastInsertRowid), ...n, createdAt: at } satisfies NotificationRecord) : null;
    },
    notificationsAfter: (afterId: number, limit = 50): NotificationRecord[] => (q.notificationsAfter.all(afterId, limit) as Record<string, any>[]).map(toNotification),
    recentNotifications: (limit = 50): NotificationRecord[] => (q.recentNotifications.all(limit) as Record<string, any>[]).map(toNotification),
    lastNotificationId: () => (q.lastNotificationId.get() as { id: number }).id,
    snapshots: () =>
      new Map((q.snapshots.all() as Record<string, any>[]).map(r => [r.key as string, { key: r.key, price: r.price, currency: r.currency, lastChargeAt: r.last_charge_at }])),
    saveSnapshots: (rows: { key: string; price: number; currency: number; lastChargeAt: number }[]) => {
      db.exec('BEGIN');
      try {
        for (const r of rows) q.upsertSnapshot.run(r.key, r.price, r.currency, r.lastChargeAt);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    pushSubscriptions: () => q.pushSubs.all() as unknown as PushSubscriptionRow[],
    addPushSubscription: (s: Omit<PushSubscriptionRow, 'created_at'>) => void q.addPushSub.run(s.endpoint, s.p256dh, s.auth, now()),
    removePushSubscription: (endpoint: string) => void q.removePushSub.run(endpoint),
    getSetting: <T,>(key: string): T | null => {
      const r = q.setting.get(key) as { value: string } | undefined;
      try {
        return r ? (JSON.parse(r.value) as T) : null;
      } catch {
        return null;
      }
    },
    setSetting: (key: string, value: unknown) => void q.setSetting.run(key, JSON.stringify(value)),
  };
};

export type Db = ReturnType<typeof openDb>;
