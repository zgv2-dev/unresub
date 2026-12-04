import * as webpush from 'web-push';
import { isQuietHour, pendingNotifications, snapshotsOf } from '@unresub/core';
import { buildSubscriptionsView } from './app.ts';
import type { CoreDb } from './core-db.ts';
import { decryptSecret, encryptSecret } from './crypto.ts';
import type { Db, NotificationRecord } from './db.ts';
import { notificationSettings } from './notify-settings.ts';
import type { Tenant } from './tenants.ts';

const BASELINE_KEY = 'notifications_baseline_done';

export interface NotifierOptions {
  instanceKey: Buffer;
  publicUrl: string | null;
  log?: (msg: string) => void;
  /** Replaces the Web Push request (tests). */
  send?: (sub: webpush.PushSubscription, payload: string) => Promise<unknown>;
}

/**
 * Turns subscription data into notifications: stores each once (the Android app pulls them by id)
 * and pushes it to every browser the person turned notifications on in.
 */
export class Notifier {
  readonly vapidPublicKey: string;
  #vapidPrivateKey: string;
  #running = new Set<string>();

  constructor(core: CoreDb, private opts: NotifierOptions) {
    // VAPID keys identify this server to browser push services; generated once per instance.
    const stored = core.getSetting('vapid');
    let keys: { publicKey: string; privateKey: string };
    if (stored) {
      const { publicKey, privateKey } = JSON.parse(stored) as { publicKey: string; privateKey: string };
      keys = { publicKey, privateKey: decryptSecret(privateKey, opts.instanceKey, 'vapid') };
    } else {
      keys = webpush.generateVAPIDKeys();
      core.setSetting('vapid', JSON.stringify({ publicKey: keys.publicKey, privateKey: encryptSecret(keys.privateKey, opts.instanceKey, 'vapid') }));
    }
    this.vapidPublicKey = keys.publicKey;
    this.#vapidPrivateKey = keys.privateKey;
  }

  #log(msg: string) {
    (this.opts.log ?? console.log)(`[notify] ${msg}`);
  }

  /** Works out what's new for one person, stores it and pushes it. Returns what was added. */
  async run(t: Tenant, now = Math.floor(Date.now() / 1000)): Promise<NotificationRecord[]> {
    if (this.#running.has(t.userId)) return [];
    this.#running.add(t.userId);
    try {
      const { db, sync } = t;
      const settings = notificationSettings(db);
      // At night nothing is decided, so new charges and price changes are still news in the morning.
      if (isQuietHour(now, settings.timeZone)) return [];

      const view = buildSubscriptionsView(db, sync, now);
      const accounts = db.listAccounts();
      const loading = accounts.some(a => a.backfilled_from == null || a.backfilled_from > sync.horizon(now));
      const baseline = loading || !db.getSetting<boolean>(BASELINE_KEY);
      const pending = pendingNotifications({
        items: view.items,
        alerts: view.alerts,
        known: db.snapshots(),
        baseline,
        settings,
        now,
        cards: new Map(accounts.map(a => [a.id, a.masked_pan])),
      });
      const added = pending.flatMap(p => db.addNotification(p, now) ?? []);
      db.saveSnapshots(snapshotsOf(view.items));
      if (!loading && accounts.length) db.setSetting(BASELINE_KEY, true);

      if (added.length) await this.#push(db, added);
      return added;
    } finally {
      this.#running.delete(t.userId);
    }
  }

  async runAll(tenants: Tenant[]) {
    for (const t of tenants) {
      await this.run(t).catch(e => this.#log(`${t.userId} failed: ${(e as Error).message}`));
    }
  }

  async #push(db: Db, items: NotificationRecord[]) {
    const subs = db.pushSubscriptions();
    if (!subs.length) return;
    const options: webpush.RequestOptions = {
      TTL: 86_400,
      vapidDetails: { subject: this.opts.publicUrl ?? 'https://github.com/zgv2-dev/unresub', publicKey: this.vapidPublicKey, privateKey: this.#vapidPrivateKey },
    };
    const send = this.opts.send ?? ((sub, payload) => webpush.sendNotification(sub, payload, options));
    for (const s of subs) {
      for (const n of items) {
        const payload = JSON.stringify({ id: n.id, title: n.title, body: n.body, tag: n.dedupe, kind: n.kind });
        try {
          await send({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload);
        } catch (e) {
          const status = (e as { statusCode?: number }).statusCode;
          // The browser dropped the subscription (unsubscribed, site data cleared): forget it.
          if (status === 404 || status === 410) {
            db.removePushSubscription(s.endpoint);
            break;
          }
          this.#log(`push failed (${status ?? (e as Error).message})`);
        }
      }
    }
  }
}
