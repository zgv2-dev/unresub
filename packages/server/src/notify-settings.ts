import { DEFAULT_NOTIFICATION_SETTINGS, NOTIFICATION_KINDS, type NotificationKind, type NotificationSettings } from '@unresub/core';
import type { Db } from './db.ts';

const SETTINGS_KEY = 'notifications';

export const notificationSettings = (db: Db): NotificationSettings => {
  const s = db.getSetting<Partial<NotificationSettings>>(SETTINGS_KEY);
  return {
    timeZone: typeof s?.timeZone === 'string' ? s.timeZone : DEFAULT_NOTIFICATION_SETTINGS.timeZone,
    kinds: Object.fromEntries(NOTIFICATION_KINDS.map(k => [k, typeof s?.kinds?.[k] === 'boolean' ? s.kinds[k] : DEFAULT_NOTIFICATION_SETTINGS.kinds[k]])) as Record<NotificationKind, boolean>,
  };
};

export const saveNotificationSettings = (db: Db, patch: { kinds?: Partial<Record<string, unknown>>; timeZone?: unknown }) => {
  const prev = notificationSettings(db);
  const kinds = { ...prev.kinds };
  for (const k of NOTIFICATION_KINDS) if (typeof patch.kinds?.[k] === 'boolean') kinds[k] = patch.kinds[k] as boolean;
  let timeZone = prev.timeZone;
  if (typeof patch.timeZone === 'string') {
    try {
      new Intl.DateTimeFormat('en', { timeZone: patch.timeZone });
      timeZone = patch.timeZone;
    } catch {}
  }
  db.setSetting(SETTINGS_KEY, { kinds, timeZone });
  return notificationSettings(db);
};
