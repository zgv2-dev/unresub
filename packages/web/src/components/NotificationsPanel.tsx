import { useEffect, useState } from 'react';
import { deviceNotifications, isNative, notificationsApi, type DeviceNotifications, type NotificationKind, type NotificationSettings } from '../api.ts';

const KINDS: { kind: NotificationKind; label: string }[] = [
  { kind: 'upcoming', label: 'Before a charge' },
  { kind: 'low_balance', label: "Subscriptions card can't cover a charge" },
  { kind: 'new_subscription', label: 'New subscription found' },
  { kind: 'price_change', label: 'Price changed' },
];

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Account → Notifications: this device on or off, and which kinds the server sends. */
export const NotificationsPanel = () => {
  const [device, setDevice] = useState<DeviceNotifications | null>(null);
  const [settings, setSettings] = useState<NotificationSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void deviceNotifications.status().then(setDevice, () => setDevice({ supported: false, enabled: false, blocked: false }));
    void notificationsApi.settings().then(async ({ settings }) => {
      // Reminder days and quiet hours follow the device's clock.
      const zone = localZone();
      setSettings(zone && zone !== settings.timeZone ? (await notificationsApi.save({ timeZone: zone })).settings : settings);
    }, e => setError((e as Error).message));
  }, []);

  const toggleDevice = async (on: boolean) => {
    setBusy(true);
    setError(null);
    try {
      if (on) setDevice(await deviceNotifications.enable());
      else {
        await deviceNotifications.disable();
        setDevice(await deviceNotifications.status());
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggleKind = async (kind: NotificationKind, on: boolean) => {
    setError(null);
    try {
      setSettings((await notificationsApi.save({ kinds: { [kind]: on } })).settings);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const where = isNative ? 'Android settings' : "the browser's site settings";

  return (
    <>
      <div className="divider-title">Notifications</div>
      {error && <p className="small error">{error}</p>}
      <div className="list card">
        <label className="toggle-row notify-row">
          <span>On this device</span>
          <span className="switch">
            <input
              type="checkbox"
              checked={!!device?.enabled}
              disabled={busy || !device?.supported || (device.blocked && !device.enabled)}
              onChange={e => void toggleDevice(e.target.checked)}
            />
            <i />
          </span>
        </label>
        {device && !device.supported && <p className="xs muted notify-note">This browser can't show notifications. Use the Android app or another browser.</p>}
        {device?.blocked && !device.enabled && <p className="xs muted notify-note">Notifications are blocked for UnReSub. Allow them in {where}.</p>}
        {settings && KINDS.map(({ kind, label }) => (
          <label key={kind} className="toggle-row notify-row">
            <span>{label}</span>
            <span className="switch">
              <input type="checkbox" checked={settings.kinds[kind]} onChange={e => void toggleKind(kind, e.target.checked)} />
              <i />
            </span>
          </label>
        ))}
      </div>
      {settings?.kinds.upcoming && <p className="xs faint" style={{ marginTop: 6 }}>Set how many days before in each subscription.</p>}
    </>
  );
};
