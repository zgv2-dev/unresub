// Service worker: shows UnReSub's Web Push notifications and opens the app when one is tapped.
// Built to /sw.js (see vite.config.ts). Typed by hand: the WebWorker lib can't share a program with DOM.

interface PushEventLike extends ExtendableEvent {
  data: { json(): unknown } | null;
}
interface NotificationEventLike extends ExtendableEvent {
  notification: Notification;
}
interface WindowClientLike {
  url: string;
  focus(): Promise<unknown>;
  navigate(url: string): Promise<unknown>;
}
interface ExtendableEvent extends Event {
  waitUntil(p: Promise<unknown>): void;
}
interface WorkerScope {
  registration: ServiceWorkerRegistration;
  clients: {
    matchAll(o: { type: 'window'; includeUncontrolled: boolean }): Promise<WindowClientLike[]>;
    openWindow(url: string): Promise<unknown>;
    claim(): Promise<void>;
  };
  skipWaiting(): Promise<void>;
  addEventListener(type: 'push', fn: (e: PushEventLike) => void): void;
  addEventListener(type: 'notificationclick', fn: (e: NotificationEventLike) => void): void;
  addEventListener(type: 'install' | 'activate', fn: (e: ExtendableEvent) => void): void;
}

const sw = self as unknown as WorkerScope;

sw.addEventListener('install', e => e.waitUntil(sw.skipWaiting()));
sw.addEventListener('activate', e => e.waitUntil(sw.clients.claim()));

sw.addEventListener('push', e => {
  let data: { title?: string; body?: string; tag?: string } = {};
  try {
    data = (e.data?.json() as typeof data) ?? {};
  } catch {}
  e.waitUntil(sw.registration.showNotification(data.title ?? 'UnReSub', { body: data.body, tag: data.tag, data: { url: '/' } }));
});

sw.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(
    sw.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => (list[0] ? list[0].focus() : sw.clients.openWindow('/'))),
  );
});

export {};
